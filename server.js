// BookMyValuer API + web app server (v11: auction reconciliation; several lenders - banks, NBFCs, co-operative banks - regional offices, valuers shared between lenders)
// Roles: ho (head office), region (zone / state / district / city office, read-only), glo (gold loan officer), valuer, agency
// Every record belongs to one institution (instId). Each institution sees only its own branches, agencies, valuers and bookings.
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '12mb' })); // KYC copies, authority letters and agreements are sent as small files

// Serve the BookMyValuer web app at the main URL
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// DB connection string is read from the MONGODB_URI environment variable set in Render. Never put the password in code.
const mongoURI = process.env.MONGODB_URI;
mongoose.connect(mongoURI)
  .then(() => console.log('Database connected.'))
  .catch(err => console.error('Database connection failed:', err.message));

// Token signing secret: TOKEN_SECRET if set, otherwise derived from the DB connection string (stable across restarts).
const TOKEN_SECRET = process.env.TOKEN_SECRET || crypto.createHash('sha256').update('bmv:' + (mongoURI || 'local')).digest('hex');
const DEFAULT_PASSWORD = 'demo123';
const DEMO_BANK = 'Aurum Bank Ltd (Demo)'; // dummy bank name for the demo data
const MAX_FILE_CHARS = 3 * 1024 * 1024; // about 2 MB once decoded
const DEFAULT_INST = 'INST01'; // records from before v9 belong to the demo bank
const CATEGORIES = { bank: 'Bank', nbfc: 'NBFC', coop: 'Co-operative bank' };
const DEMO_INSTITUTIONS = [['INST01', DEMO_BANK, 'bank'], ['INST02', 'Hemadri Finance Ltd (Demo)', 'nbfc'], ['INST03', 'Sampada Co-operative Bank Ltd (Demo)', 'coop']];
// Regional hierarchy above the branch: zone > state > district > city
const LEVELS = ['zone', 'state', 'district', 'city'];
const LEVEL_LABEL = { zone: 'Zone', state: 'State', district: 'District', city: 'City' };
const ZONES = ['North', 'South', 'East', 'West'];
const ZONE_OF_STATE = {
  'Andhra Pradesh': 'South', 'Karnataka': 'South', 'Kerala': 'South', 'Tamil Nadu': 'South', 'Telangana': 'South', 'Puducherry': 'South', 'Lakshadweep': 'South', 'Andaman and Nicobar Islands': 'South',
  'Delhi': 'North', 'Haryana': 'North', 'Himachal Pradesh': 'North', 'Jammu and Kashmir': 'North', 'Ladakh': 'North', 'Punjab': 'North', 'Rajasthan': 'North', 'Uttar Pradesh': 'North', 'Uttarakhand': 'North', 'Chandigarh': 'North',
  'Arunachal Pradesh': 'East', 'Assam': 'East', 'Bihar': 'East', 'Jharkhand': 'East', 'Manipur': 'East', 'Meghalaya': 'East', 'Mizoram': 'East', 'Nagaland': 'East', 'Odisha': 'East', 'Sikkim': 'East', 'Tripura': 'East', 'West Bengal': 'East',
  'Goa': 'West', 'Gujarat': 'West', 'Maharashtra': 'West', 'Madhya Pradesh': 'West', 'Chhattisgarh': 'West', 'Dadra and Nagar Haveli and Daman and Diu': 'West'
};
const STATE_NAMES = Object.keys(ZONE_OF_STATE);

// ---------- Schemas ----------
const payoutSchema = new mongoose.Schema({
  mode: { type: String, default: 'per_case' }, // per_case | percent | slab
  disbursedPerCase: { type: Number, default: 0 }, // flat fee for a disbursed case (per_case mode)
  notInterestedPerCase: { type: Number, default: 0 }, // flat fee when the customer did not take the loan (all modes)
  rejectedPerCase: Number, // flat fee when the bank rejected the loan (all modes); blank = same as not interested
  percent: { type: Number, default: 0 }, // % of disbursed loan amount (percent mode)
  slabs: { type: [{ upTo: Number, amount: Number }], default: [] } // fee by loan amount band (slab mode)
}, { _id: false });

const institutionSchema = new mongoose.Schema({
  instId: { type: String, unique: true, required: true },
  name: { type: String, required: true },
  category: { type: String, default: 'bank' }, // bank | nbfc | coop
  sharedDemoDone: Boolean // demo valuers VAL016 / VAL017 linked to the NBFC / co-op bank once
}, { collection: 'Institution' });
const Institution = mongoose.model('Institution', institutionSchema);

const settingsSchema = new mongoose.Schema({
  key: { type: String, unique: true, default: DEFAULT_INST }, // one settings record per institution (key = instId)
  approvalMode: { type: String, default: 'agency_with_ho_approval' }, // agency_with_ho_approval | ho_only
  maxValuerSharePct: { type: Number, default: 30 }, // risk flag when one valuer does more than this share of a branch's cases
  valuerIdPrefix: { type: String, default: 'VAL' },
  agencyIdPrefix: { type: String, default: 'AG' },
  independentPayout: { type: payoutSchema, default: () => ({}) },
  declineCooldownHours: { type: Number, default: 24 },
  dispatchWaveSize: { type: Number, default: 5 }, // quick requests: valuers per round
  dispatchWaveSecs: { type: Number, default: 60 }, // quick requests: wait this long before the next round // a valuer who declines or cancels is paused for new requests this long
  blockAfterDeclines: { type: Number, default: 3 }, // declines/cancellations before a valuer is blocked for that branch
  lateGraceMins: { type: Number, default: 10 }, // arrival counts as late when this many minutes past the promised ETA
  contractAlertDays: { type: Number, default: 60 }, // warn head office this many days before an agency contract expires
  auctionWeightTolPct: { type: Number, default: 2 }, // auction: flag when the net weight found is this % below the valued net weight
  auctionPurityTolPts: { type: Number, default: 3 }, // auction: flag when the purity found is this many points (%) below the valued karat
  auctionValueTolPct: { type: Number, default: 20 }, // auction: flag when the auction amount is this % below the valuation
  // v12 gold loan desk (pledge receipt generated in BookMyValuer; on by default for co-operative banks)
  loanDeskOn: Boolean,
  goldRateSource: { type: String, default: 'manual' }, // manual (HO types it in) | feed (fetched from a published rate)
  goldRateFeed: { type: Object, default: () => ({ url: '', path: '', unit: 'g', purity: '22', headerName: '', headerValue: '' }) },
  ltvUpTo1: { type: Number, default: 250000 }, ltvPct1: { type: Number, default: 85 }, // RBI 2025 directions: tiered LTV by loan amount
  ltvUpTo2: { type: Number, default: 500000 }, ltvPct2: { type: Number, default: 80 },
  ltvPct3: { type: Number, default: 75 },
  glInterestPct: { type: Number, default: 9.5 }, // % a year, simple interest
  glPenalPct: { type: Number, default: 2 }, // extra % a year on overdue amounts
  glProcessingFeePct: { type: Number, default: 0.25 },
  glTenureMonths: { type: Number, default: 12 },
  glNoticeDays: { type: Number, default: 30 }, // notice to the borrower before an auction
  loanNoMode: { type: String, default: 'both' }, // auto | manual | both
  loanNoPrefix: { type: String, default: 'GL' }
}, { collection: 'Settings' });
const Settings = mongoose.model('Settings', settingsSchema);

const branchSchema = new mongoose.Schema({
  branchCode: { type: String, unique: true, required: true },
  branchName: { type: String, required: true },
  instId: String,
  bankName: String, // institution name, kept for display
  locality: String,
  zone: String, // North | South | East | West
  state: String,
  district: String,
  city: String,
  address: String,
  location: { type: { type: String, default: 'Point' }, coordinates: [Number] }, // [lng, lat]
  geofenceRadiusThreshold: String,
  operatingHoursWindow: String
}, { collection: 'branches' });
const Branch = mongoose.model('Branch', branchSchema);

const gloSchema = new mongoose.Schema({
  employeeId: { type: String, unique: true, required: true },
  fullName: { type: String, required: true },
  instId: String,
  contactMobile: String,
  email: String,
  roleDesignation: String,
  allocatedBranchCode: String,
  passwordHash: String
}, { collection: 'GLO' });
const GloUser = mongoose.model('GLO', gloSchema);

const agencySchema = new mongoose.Schema({
  agencyId: { type: String, unique: true, required: true },
  agencyName: { type: String, required: true },
  instId: String,
  officerName: String, // nodal officer
  contactMobile: String,
  email: String,
  gstin: String,
  pan: String,
  address: String,
  cities: { type: [String], default: [] }, // areas the agency serves
  payout: { type: payoutSchema, default: () => ({}) },
  agreementDoc: String,
  agreementName: String,
  contractExpiry: Date, // head office is alerted before this date
  active: { type: Boolean, default: true },
  passwordHash: String
}, { collection: 'Valuer Agency' });
const Agency = mongoose.model('Agency', agencySchema);

const valuerSchema = new mongoose.Schema({
  sysId: { type: String, unique: true, required: true },
  name: { type: String, required: true },
  instId: String, // home lender: the one that added (and approves / disengages) this valuer
  instIds: { type: [String], default: [] }, // every lender this valuer works for, home lender included
  contactMobile: String,
  email: String,
  baseAddress: String,
  lat: Number,
  lng: Number,
  agencyId: { type: String, default: null }, // null = independent
  branchCodes: { type: [String], default: [] }, // branches this valuer may serve (empty = any)
  cities: { type: [String], default: [] }, // or cities / areas they may serve (empty = any)
  status: { type: String, default: 'available' }, // available | engaged | offline
  approval: { type: String, default: 'approved' }, // pending | approved | rejected
  active: { type: Boolean, default: true }, // false = disengaged
  disengagedReason: String,
  disengagedAt: Date,
  rejectReason: String,
  addedBy: String, // e.g. "agency:AG01" or "ho:HO001"
  approvedBy: String,
  approvedAt: Date,
  kycIdType: String,
  kycIdNumber: String,
  kycDoc: String, // uploaded KYC copy (data URL)
  authorityLetter: String, // agency authority letter (data URL)
  ekyc: { status: { type: String, default: 'none' }, panMasked: String, aadhaarLast4: String, at: Date },
  rejectionsCount: { type: Number, default: 0 }, // declines + cancellations after accepting
  pausedUntil: Date, // not offered new requests until then (after a decline or cancellation)
  previousSysIds: { type: [String], default: [] }, // earlier IDs of the same person (moved between agencies)
  previousAgencies: { type: [String], default: [] },
  movedToSysId: String, // set on the old record when the person was re-added under another agency
  blacklistedBranchCodes: { type: [String], default: [] },
  facePhoto: String,
  faceDescriptor: [Number],
  lastLat: Number, lastLng: Number, lastLocAt: Date,
  pushTokens: { type: [String], default: [] }, // v17: Firebase addresses of the valuer's phones running the app
  passwordHash: String
}, { collection: 'Valuer' });
const Valuer = mongoose.model('Valuer', valuerSchema);

const hoSchema = new mongoose.Schema({
  userId: { type: String, unique: true, required: true },
  fullName: String,
  instId: String,
  passwordHash: String
}, { collection: 'HO' });
const HoUser = mongoose.model('HO', hoSchema);

// Zone, state, district or city office: sees the branches in its area (read-only)
const regionSchema = new mongoose.Schema({
  userId: { type: String, unique: true, required: true },
  fullName: String,
  instId: String,
  level: { type: String, required: true }, // zone | state | district | city
  area: { type: String, required: true }, // e.g. "South", "Karnataka", "Bengaluru Urban", "Bengaluru"
  passwordHash: String
}, { collection: 'Regional' });
const RegionUser = mongoose.model('Regional', regionSchema);

const bookingSchema = new mongoose.Schema({
  bookingId: { type: String, unique: true, required: true },
  refId: String, // auto-generated reference for every request, e.g. REF-261127-0003
  repeatOf: String, // refId of an earlier booking when the customer came back for a fresh valuation
  instId: String,
  branchCode: String,
  gloId: String,
  valuerSysId: String,
  agencyId: String,
  lan: String, // loan account / application number: optional at booking, required at closure
  customerName: String, // optional, depending on the bank's information-security policy
  distanceKm: Number,
  pickedRank: Number, // 1 = GLO picked the nearest available valuer
  nearestValuerSysId: String,
  nearestDistanceKm: Number,
  // v14 quick requests: offered to the nearest valuers in rounds, the first to accept gets it
  dispatchMode: String, // quick | (blank = the GLO picked one valuer)
  dispatchWave: Number, waveStartedAt: Date, dispatchEndedAt: Date,
  offeredTo: { type: [String], default: undefined }, // valuers who can still accept
  triedSysIds: { type: [String], default: undefined }, // everyone it was offered to, in order
  passedSysIds: { type: [String], default: undefined },
  // requested | accepted (en route) | arrived | in_progress | valued | closed_disbursed | closed_not_interested | closed_rejected
  // | rejected (valuer declined) | cancelled_by_valuer | cancelled_by_glo
  status: { type: String, default: 'requested' },
  etaMins: Number,
  startLat: Number, startLng: Number,
  trackingMode: { type: String, default: 'simulated' },
  simSeconds: { type: Number, default: 60 },
  valuationAmount: Number,
  itemCount: Number,
  grossWeightG: Number,
  stoneWeightG: Number,
  netWeightG: Number,
  karat: Number,
  preciousStones: { type: [{ type: { type: String }, weightCt: Number }], default: [] }, // recorded for audit/auction, not lent against
  itemLines: { type: Array, default: undefined }, // optional item-by-item valuation: [{ desc, qty, grossG, stoneG, netG, karat }]
  loanId: String, // gold loan created on the loan desk for this valuation
  closeReason: String, // optional reason for a rejected / not-interested closure
  loanAmount: Number,
  fee: Number, // agency / valuer payout for this case
  rating: Number,
  ratingComment: String,
  requestedAt: { type: Date, default: Date.now },
  respondedAt: Date,
  acceptedAt: Date,
  arrivedAt: Date,
  startedAt: Date, // GLO confirmed check-in: valuation starts
  valuedAt: Date, // valuer submitted the valuation
  closedAt: Date, // GLO closed the case
  completedAt: Date, // legacy (v4/v5)
  ratedAt: Date,
  cancelledAt: Date,
  cancelledBy: String, // e.g. "valuer:VAL001" or "glo:GLO101"
  cancelReason: String,
  noShow: Boolean, // GLO cancelled because the valuer did not arrive
  lateByMins: Number, // minutes past the promised ETA at check-in (0 = on time)
  lateNotifiedAt: Date,
  checkinPhoto: String,
  faceDistance: Number,
  faceAttempts: { type: Number, default: 0 },
  checkinDistanceM: Number,
  timestamp: { type: Date, default: Date.now },
  auction: { type: Object, default: undefined }, // set when an auction file matched this case: { batchId, date, amount, netWeightG, purityPct, flags, ... }
  sample: Boolean // generated demo history
}, { collection: 'Booking' });
const Booking = mongoose.model('Booking', bookingSchema);

// One uploaded auction file and the report built from it
const auctionBatchSchema = new mongoose.Schema({
  batchId: { type: String, unique: true, required: true },
  instId: String,
  fileName: String,
  uploadedBy: String,
  uploadedAt: { type: Date, default: Date.now },
  summary: Object,
  rows: { type: Array, default: [] }
}, { collection: 'AuctionBatch' });
const AuctionBatch = mongoose.model('AuctionBatch', auctionBatchSchema);

// Gold rate per institution per day (22 karat, rupees per gram)
const goldRateSchema = new mongoose.Schema({
  key: { type: String, unique: true, required: true }, // instId:YYYY-MM-DD
  instId: String,
  date: String, // YYYY-MM-DD (India)
  rate22: Number,
  source: String, // manual | feed | demo
  setBy: String,
  setAt: { type: Date, default: Date.now }
}, { collection: 'GoldRate' });
const GoldRate = mongoose.model('GoldRate', goldRateSchema);

// A gold loan made on the loan desk from a valuation; it produces the application, appraisal certificate, pledge receipt and sanction letter
const goldLoanSchema = new mongoose.Schema({
  loanId: { type: String, unique: true, required: true }, // internal ID, e.g. GLN00001
  loanNo: String, // the lender's loan number (generated or typed in)
  instId: String,
  bankName: String,
  branchCode: String,
  branchName: String,
  branchAddress: String,
  gloId: String,
  gloName: String,
  bookingId: String,
  refId: String,
  valuerSysId: String,
  valuerName: String,
  agencyName: String,
  valuedAt: Date,
  status: { type: String, default: 'draft' }, // draft | sanctioned | cancelled
  borrower: { type: Object, default: () => ({}) },
  items: { type: Array, default: [] },
  totals: { type: Object, default: () => ({}) },
  rate: { type: Object, default: () => ({}) }, // { date, latest, avg30, reference, source }
  securityValue: Number, // lower of the rate-based value and the valuer's valuation
  valuerValuation: Number,
  scheme: String, // bullet | monthly_interest | emi
  emi: Number, emiStart: Date, emiSchedule: { type: Array, default: undefined }, // v15 monthly EMI loans
  emiTiming: String, tenureUnit: String, // v16: EMI at the start (advance) or end (arrears) of each month; tenure entered in months or years
  amount: Number,
  interestPct: Number,
  penalPct: Number,
  tenureMonths: Number,
  processingFee: Number,
  ltvPct: Number, // permitted LTV for this amount
  ltvActualPct: Number, // amount (with interest to maturity for bullet loans) as % of the security value
  eligible: Number,
  maturityAmount: Number,
  disbursalMode: String, // cash | account | neft
  packetNo: String,
  noticeDays: Number,
  otpHash: String,
  otpExpiresAt: Date,
  otpAttempts: { type: Number, default: 0 },
  otpVerifiedAt: Date,
  createdAt: { type: Date, default: Date.now },
  sanctionedAt: Date,
  dueDate: Date,
  cancelledAt: Date,
  cancelReason: String,
  // v13 servicing
  principalOut: Number, interestBal: Number, penalBal: Number, accruedTo: Date, interestPaidThrough: Date,
  txns: { type: Array, default: undefined }, notices: { type: Array, default: undefined }, history: { type: Array, default: undefined },
  closedAt: Date, releasedAt: Date, release: Object, renewalCount: Number, lastRenewedAt: Date, originalAmount: Number,
  pending: Object, pendingOtpHash: String, pendingOtpExp: Date, pendingAttempts: Number
}, { collection: 'GoldLoan' });
const GoldLoan = mongoose.model('GoldLoan', goldLoanSchema);

const eventSchema = new mongoose.Schema({
  audience: [String], // e.g. "glo:GLO101", "valuer:VAL001", "agency:AG01", "ho"
  type: String,
  title: String,
  message: String,
  bookingId: String,
  createdAt: { type: Date, default: Date.now }
}, { collection: 'Event' });
eventSchema.index({ audience: 1, createdAt: 1 });
const EventLog = mongoose.model('Event', eventSchema);

// ---------- Helpers ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}
function checkPassword(pw, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(String(pw), salt, 32);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}
function signToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 12 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readToken(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const data = JSON.parse(Buffer.from(body, 'base64url').toString());
  return data.exp > Date.now() ? data : null;
}
function auth(...roles) {
  return (req, res, next) => {
    const user = readToken((req.headers.authorization || '').replace('Bearer ', ''));
    if (!user) return res.status(401).json({ message: 'Please log in again.' });
    if (roles.length && !roles.includes(user.role)) return res.status(403).json({ message: 'Your role cannot do this.' });
    req.user = user;
    next();
  };
}
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (!e.status) console.error(e);
  res.status(e.status || 400).json({ message: e.code === 11000 ? 'This ID already exists.' : (e.message || 'Server error.') });
});
function km(lat1, lon1, lat2, lon2) {
  const R = 6371, dLat = (lat2 - lat1) * Math.PI / 180, dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
async function notify(audience, type, title, message, bookingId) {
  const aud = [...new Set(audience.filter(Boolean))];
  await EventLog.create({ audience: aud, type, title, message, bookingId });
  const valuers = aud.filter(a => a.startsWith('valuer:')).map(a => a.slice(7));
  if (valuers.length && fcm.cfg) pushToValuers(valuers, type, title, message, bookingId).catch(e => console.error('Push failed:', e.message));
}

// ---------- v17: push alerts to the valuer Android app (Firebase Cloud Messaging, HTTP v1) ----------
// Set FIREBASE_SERVICE_ACCOUNT on Render to the Firebase service-account JSON. Without it, nothing is sent.
const fcm = { cfg: null, token: null, exp: 0 };
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const c = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (c.project_id && c.client_email && c.private_key) fcm.cfg = c; else console.error('FIREBASE_SERVICE_ACCOUNT is missing project_id, client_email or private_key');
  }
} catch (e) { console.error('FIREBASE_SERVICE_ACCOUNT is not valid JSON'); }
async function fcmAccessToken() {
  if (fcm.token && fcm.exp > Date.now() + 60000) return fcm.token;
  const now = Math.floor(Date.now() / 1000), b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: fcm.cfg.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(fcm.cfg.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Firebase sign-in failed: ' + (j.error_description || j.error || r.status));
  fcm.token = j.access_token; fcm.exp = Date.now() + (j.expires_in || 3600) * 1000;
  return fcm.token;
}
const URGENT_PUSH = ['requested', 'cancelled', 'late'];
async function pushToValuers(sysIds, type, title, message, bookingId) {
  const vs = await Valuer.find({ sysId: { $in: sysIds } }).select('sysId pushTokens').lean();
  const targets = vs.flatMap(v => (v.pushTokens || []).map(t => ({ sysId: v.sysId, t })));
  if (!targets.length) return;
  const at = await fcmAccessToken(), url = `https://fcm.googleapis.com/v1/projects/${fcm.cfg.project_id}/messages:send`;
  const urgent = URGENT_PUSH.includes(type);
  await Promise.all(targets.map(async ({ sysId, t }) => {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: t, notification: { title, body: message }, data: { type, bookingId: bookingId || '' },
        android: { priority: urgent ? 'HIGH' : 'NORMAL', ttl: urgent ? '300s' : '3600s', notification: { channel_id: urgent ? 'requests' : 'updates', sound: 'default', tag: bookingId || type } } } }) });
    if (r.status === 404 || r.status === 400) { // the app was removed or the address expired
      const j = await r.json().catch(() => ({}));
      const code = JSON.stringify(j);
      if (/UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT/.test(code)) await removePushToken(sysId, t);
    }
  }));
}
async function removePushToken(sysId, t) {
  const v = await Valuer.findOne({ sysId }).select('pushTokens').lean();
  if (v && (v.pushTokens || []).includes(t)) await Valuer.updateOne({ sysId }, { $set: { pushTokens: v.pushTokens.filter(x => x !== t) } });
}
const HEAVY = ['passwordHash', 'facePhoto', 'faceDescriptor', 'kycDoc', 'authorityLetter', 'agreementDoc', 'pushTokens'];
const strip = doc => {
  const o = doc.toObject ? doc.toObject() : { ...doc };
  o.hasFace = !!(o.faceDescriptor && o.faceDescriptor.length);
  o.hasKycDoc = !!o.kycDoc; o.hasAuthorityLetter = !!o.authorityLetter; o.hasAgreement = !!o.agreementDoc;
  HEAVY.forEach(k => delete o[k]);
  return o;
};
const inr = n => '₹' + Number(n).toLocaleString('en-IN');
const IST_MS = 5.5 * 3600 * 1000;
function refPrefix(date) { return 'REF-' + new Date(date.getTime() + IST_MS).toISOString().slice(2, 10).replace(/-/g, ''); }
// Next reference ID for today (IST): REF-YYMMDD-0001, -0002, ...
async function nextRefId(now = new Date()) {
  const prefix = refPrefix(now);
  const last = await Booking.findOne({ refId: new RegExp('^' + prefix + '-') }).sort({ refId: -1 }).select('refId').lean();
  const n = last ? parseInt(last.refId.split('-')[2], 10) : 0;
  return `${prefix}-${String(n + 1).padStart(4, '0')}`;
}
// Next auto ID such as VAL021 or AG04, following the bank's prefix
async function nextId(Model, field, prefix, width) {
  const docs = await Model.find({ [field]: new RegExp('^' + prefix.replace(/[^A-Za-z0-9]/g, '') + '\\d+$') }).select(field).lean();
  const max = docs.reduce((m, d) => Math.max(m, parseInt(String(d[field]).slice(prefix.length), 10) || 0), 0);
  return prefix + String(max + 1).padStart(width, '0');
}
// How a booking is named in messages: reference ID, plus the LAN when one was given
const tag = b => b.lan ? `${b.refId || b.bookingId}, LAN ${b.lan}` : (b.refId || b.bookingId);
const num = v => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return isFinite(n) ? n : NaN; };
const list = v => (Array.isArray(v) ? v : String(v || '').split(/[,;|]/)).map(s => String(s).trim()).filter(Boolean);
function dateField(v, label) {
  if (v == null || v === '') return undefined;
  const str = String(v).trim(), dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(str);
  const d = new Date(dmy ? `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}T00:00:00+05:30` : /^\d{4}-\d{2}-\d{2}$/.test(str) ? str + 'T00:00:00+05:30' : str);
  if (isNaN(d)) throw new HttpError(400, `${label} is not a valid date.`);
  return d;
}
function fileField(v, label) {
  if (!v) return undefined;
  if (typeof v !== 'string' || !/^data:(image\/(png|jpe?g|webp)|application\/pdf);base64,/.test(v)) throw new HttpError(400, `${label} must be a PDF or image file.`);
  if (v.length > MAX_FILE_CHARS) throw new HttpError(400, `${label} is too large. Keep files under 2 MB.`);
  return v;
}
async function getSettings(instId = DEFAULT_INST) {
  let s = await Settings.findOne({ key: instId });
  if (!s) s = await Settings.create({ key: instId, independentPayout: { mode: 'per_case', disbursedPerCase: 350, notInterestedPerCase: 150 } });
  if (s.loanDeskOn == null) { const inst = await Institution.findOne({ instId }); s.loanDeskOn = !!(inst && inst.category === 'coop'); await s.save(); }
  return s;
}
// ---------- Which institution / area a logged-in user may see ----------
const instOf = u => (u && u.instId) || DEFAULT_INST; // tokens from before v9 have no instId: they belong to the demo bank
const hoKey = u => 'ho:' + instOf(u); // popups for one institution's head office
const inInst = u => ({ instId: instOf(u) });
// Branch filter for the user: regional users see only their zone / state / district / city
function branchFilter(u) {
  const q = inInst(u);
  if (u.role === 'region') q[u.level] = new RegExp('^' + String(u.area).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
  if (u.role === 'glo') q.branchCode = u.branchCode;
  return q;
}
async function regionBranchCodes(u) { return (await Branch.find(branchFilter(u)).select('branchCode').lean()).map(b => b.branchCode); }
// Bookings the user may see
async function bookingFilter(u) {
  if (u.role === 'glo') return { branchCode: u.branchCode };
  if (u.role === 'valuer') return { $or: [{ valuerSysId: u.id }, { status: 'requested', offeredTo: u.id }] };
  if (u.role === 'agency') return { agencyId: u.id };
  if (u.role === 'region') return { ...inInst(u), branchCode: { $in: await regionBranchCodes(u) } };
  return inInst(u);
}
async function institutionOf(instId) { return Institution.findOne({ instId: instId || DEFAULT_INST }); }
// State and zone as typed or picked: match the official state name; zone follows the state unless given
function geoFields(b) {
  const out = {};
  const st = str(b.state);
  if (st) {
    const hit = STATE_NAMES.find(n => n.toLowerCase() === st.toLowerCase().replace(/&/g, 'and').replace(/\s+/g, ' '));
    if (!hit) throw new HttpError(400, `State "${st}" is not a state or union territory of India.`);
    out.state = hit;
  }
  const z = str(b.zone);
  if (z) {
    const hit = ZONES.find(n => n.toLowerCase() === z.toLowerCase().replace(/\s*zone$/i, ''));
    if (!hit) throw new HttpError(400, `Zone must be North, South, East or West.`);
    out.zone = hit;
  } else if (out.state) out.zone = ZONE_OF_STATE[out.state];
  out.district = str(b.district); out.city = str(b.city);
  return out;
}
function cleanPayout(p = {}) {
  const mode = ['per_case', 'percent', 'slab'].includes(p.mode) ? p.mode : 'per_case';
  const slabs = (Array.isArray(p.slabs) ? p.slabs : []).map(s => ({ upTo: num(s.upTo), amount: num(s.amount) }))
    .filter(s => s.upTo > 0 && s.amount >= 0).sort((a, b) => a.upTo - b.upTo);
  if (mode === 'slab' && !slabs.length) throw new HttpError(400, 'Add at least one slab (loan amount up to, fee).');
  const rej = p.rejectedPerCase === '' || p.rejectedPerCase == null ? null : num(p.rejectedPerCase);
  return { mode, disbursedPerCase: num(p.disbursedPerCase) || 0, notInterestedPerCase: num(p.notInterestedPerCase) || 0, rejectedPerCase: rej >= 0 ? rej : null, percent: num(p.percent) || 0, slabs };
}
// Fee for one closed case, from the agency's payout grid (or the independent-valuer grid)
function computeFee(p, outcome, loanAmount) {
  if (!p) return 0;
  if (outcome === 'not_interested') return p.notInterestedPerCase || 0;
  if (outcome === 'rejected') return p.rejectedPerCase != null ? p.rejectedPerCase : (p.notInterestedPerCase || 0);
  if (p.mode === 'percent') return Math.round((loanAmount || 0) * (p.percent || 0) / 100);
  if (p.mode === 'slab') {
    const slabs = [...(p.slabs || [])].sort((a, b) => a.upTo - b.upTo);
    if (!slabs.length) return 0;
    return (slabs.find(s => (loanAmount || 0) <= s.upTo) || slabs[slabs.length - 1]).amount;
  }
  return p.disbursedPerCase || 0;
}
// Can this valuer serve this branch? Branch mapping wins over city mapping; no mapping = any branch.
// instCodes: the branch codes of the branch's own lender, so another lender's branch mapping does not limit this one
function servesBranch(v, branch, instCodes) {
  const codes = (v.branchCodes || []).filter(c => !instCodes || instCodes.has(c));
  if (codes.length) return codes.includes(branch.branchCode);
  if (v.cities && v.cities.length) return v.cities.map(c => c.toLowerCase()).includes(String(branch.city || '').toLowerCase());
  return true;
}
const bookable = v => v.approval !== 'pending' && v.approval !== 'rejected' && v.active !== false;
const isPaused = v => v.pausedUntil && new Date(v.pausedUntil) > new Date();
const lendersOf = v => (v.instIds && v.instIds.length ? v.instIds : [v.instId || DEFAULT_INST]);
const servesInst = (v, instId) => lendersOf(v).includes(instId || DEFAULT_INST);
const valuerInInst = u => ({ instIds: instOf(u) });
async function instBranchCodes(instId) { return new Set((await Branch.find({ instId: instId || DEFAULT_INST }).select('branchCode').lean()).map(b => b.branchCode)); }
// Same person? Compare KYC ID number and mobile number, ignoring spaces and the +91 prefix
const kycKey = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const mobileKey = v => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
// Across all lenders: one person has one valuer record, which several lenders can share
async function findSamePerson(b, exceptSysId) {
  const k = kycKey(b.kycIdNumber), m = mobileKey(b.contactMobile);
  if (!k && !m) return [];
  return (await Valuer.find({})).filter(v => v.sysId !== exceptSysId && ((k && kycKey(v.kycIdNumber) === k) || (m && mobileKey(v.contactMobile) === m)));
}
async function agencyLabel(id) { if (!id) return 'as an independent valuer'; const a = await Agency.findOne({ agencyId: id }); return `with ${a ? a.agencyName : id}`; }
const FACE_MATCH_THRESHOLD = 0.5; // lower = stricter; same person is typically 0.2-0.45
function faceDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 128 || b.length !== 128) return null;
  return Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0));
}
// Where is the valuer for this booking right now? Simulated drive (demo) or last real GPS fix.
function currentPosition(b, v, branch) {
  const [bLng, bLat] = branch.location.coordinates;
  if (b.status !== 'accepted' && b.status !== 'requested' && b.status !== 'rejected') return { lat: bLat, lng: bLng, progress: 1 };
  if (b.status !== 'accepted') return { lat: v.lat, lng: v.lng, progress: 0 };
  if (b.trackingMode === 'gps' && v.lastLat != null) {
    const total = km(b.startLat, b.startLng, bLat, bLng) || 0.001;
    return { lat: v.lastLat, lng: v.lastLng, progress: Math.max(0, Math.min(1, 1 - km(v.lastLat, v.lastLng, bLat, bLng) / total)) };
  }
  const p = Math.min(1, (Date.now() - new Date(b.acceptedAt || b.respondedAt).getTime()) / 1000 / (b.simSeconds || 60));
  const e = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2; // ease in-out
  return { lat: b.startLat + (bLat - b.startLat) * e, lng: b.startLng + (bLng - b.startLng) * e, progress: p };
}
// Available valuers for a branch, nearest first, as the GLO sees them
async function candidatesFor(branch) {
  const [bLng, bLat] = branch.location.coordinates;
  const codes = await instBranchCodes(branch.instId);
  const all = (await Valuer.find({ instIds: branch.instId || DEFAULT_INST })).filter(v => bookable(v) && servesBranch(v, branch, codes));
  const valuers = all.filter(v => !isPaused(v));
  return {
    hidden: all.length - valuers.length,
    list: valuers.map(v => ({ v, distanceKm: km(bLat, bLng, v.lat, v.lng), blacklisted: v.blacklistedBranchCodes.includes(branch.branchCode) })).sort((a, b) => a.distanceKm - b.distanceKm)
  };
}

// ---------- Auth ----------
// v17: what the valuer app needs to know: whether push alerts are on, and the latest app version (from the GitHub release)
const APP_REPO = process.env.APP_REPO || 'pillairishikesh-hue/bmv-cloud';
const appRelease = { at: 0, version: null };
app.get('/api/app/config', wrap(async (req, res) => {
  if (Date.now() - appRelease.at > 15 * 60 * 1000) {
    appRelease.at = Date.now();
    try {
      const r = await fetch(`https://api.github.com/repos/${APP_REPO}/releases/tags/valuer-app`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'bookmyvaluer' }, signal: AbortSignal.timeout(5000) });
      if (r.ok) { const j = await r.json(); const m = /(\d+\.\d+\.\d+)/.exec(j.name || ''); if (m) appRelease.version = m[1]; }
    } catch (e) { /* keep the last known version */ }
  }
  res.json({ push: !!fcm.cfg, latestVersion: appRelease.version, apkUrl: `https://github.com/${APP_REPO}/releases/download/valuer-app/bmv-valuer.apk` });
}));
app.post('/api/login', wrap(async (req, res) => {
  const { role, id, password } = req.body;
  const uid = String(id || '').trim();
  let user = null, profile = null;
  if (role === 'ho') { user = await HoUser.findOne({ userId: uid }); profile = user && { id: user.userId, name: user.fullName }; }
  if (role === 'region') { user = await RegionUser.findOne({ userId: uid }); profile = user && { id: user.userId, name: user.fullName, level: user.level, area: user.area }; }
  if (role === 'glo') {
    user = await GloUser.findOne({ employeeId: uid });
    if (user) { const b = await Branch.findOne({ branchCode: user.allocatedBranchCode }); profile = { id: user.employeeId, name: user.fullName, branchCode: user.allocatedBranchCode, branchName: b ? b.branchName : '' }; }
  }
  if (role === 'valuer') { user = await Valuer.findOne({ sysId: uid }); profile = user && { id: user.sysId, name: user.name, agencyId: user.agencyId }; }
  if (role === 'agency') { user = await Agency.findOne({ agencyId: uid }); profile = user && { id: user.agencyId, name: user.agencyName }; }
  if (!user || !checkPassword(password, user.passwordHash)) return res.status(401).json({ message: 'Wrong ID or password.' });
  const inst = await institutionOf(user.instId);
  Object.assign(profile, { instId: user.instId || DEFAULT_INST, instName: inst ? inst.name : DEMO_BANK, category: inst ? inst.category : 'bank' });
  if (role === 'glo') profile.bankName = profile.instName;
  if (role === 'valuer' && user.approval === 'pending') return res.status(403).json({ message: 'Your profile is waiting for head office approval.' });
  if (role === 'valuer' && user.approval === 'rejected') return res.status(403).json({ message: 'Your profile was not approved. Please contact your agency.' });
  if (role === 'valuer' && user.active === false) return res.status(403).json({ message: 'Your profile has been disengaged. Please contact your agency.' });
  if (role === 'agency' && user.active === false) return res.status(403).json({ message: 'This agency is not active.' });
  const session = { role, ...profile };
  res.json({ token: signToken(session), user: session });
}));

// ---------- Institution (the lender using BookMyValuer) ----------
app.get('/api/institution', auth(), wrap(async (req, res) => {
  const i = await institutionOf(instOf(req.user));
  res.json({ instId: i.instId, name: i.name, category: i.category, categoryLabel: CATEGORIES[i.category] || i.category, categories: CATEGORIES });
}));
app.put('/api/institution', auth('ho'), wrap(async (req, res) => {
  const i = await institutionOf(instOf(req.user));
  const name = str(req.body.name), category = str(req.body.category);
  if (category && !CATEGORIES[category]) throw new HttpError(400, 'Category must be Bank, NBFC or Co-operative bank.');
  if (req.body.name != null && !name) throw new HttpError(400, 'Institution name cannot be blank.');
  if (name && name !== i.name) { i.name = name.slice(0, 120); await Branch.updateMany({ instId: i.instId }, { bankName: i.name }); }
  if (category) i.category = category;
  await i.save();
  res.json({ instId: i.instId, name: i.name, category: i.category, categoryLabel: CATEGORIES[i.category] });
}));
// ---------- Regional logins (zone / state / district / city offices), created by HO ----------
const LEVEL_PREFIX = { zone: 'ZN', state: 'ST', district: 'DT', city: 'CT' };
async function createRegion(b, s, user) {
  const lv = str(b.level).toLowerCase().replace(/\s*(office|level)$/, '');
  const level = LEVELS.find(l => l === lv || LEVEL_LABEL[l].toLowerCase() === lv);
  if (!level) throw new HttpError(400, 'Level must be zone, state, district or city.');
  let area = str(b.area);
  if (!area) throw new HttpError(400, `Enter the ${level} this login covers.`);
  if (level === 'zone') area = geoFields({ zone: area }).zone;
  if (level === 'state') area = geoFields({ state: area }).state;
  const userId = str(b.userId).toUpperCase() || await nextId(RegionUser, 'userId', LEVEL_PREFIX[level], 3);
  if (!/^[A-Z0-9_-]{3,20}$/.test(userId)) throw new HttpError(400, 'Login ID can have letters, numbers, - and _ only (3 to 20).');
  if (await RegionUser.findOne({ userId })) throw new HttpError(409, `Login ID ${userId} already exists.`);
  const fullName = str(b.fullName) || `${area} ${LEVEL_LABEL[level]} Office`;
  return RegionUser.create({ userId, fullName: fullName.slice(0, 120), instId: instOf(user), level, area, passwordHash: hashPassword(b.password || DEFAULT_PASSWORD) });
}
app.get('/api/regions', auth('ho'), wrap(async (req, res) => res.json((await RegionUser.find(inInst(req.user)).sort({ userId: 1 })).map(strip))));
app.post('/api/regions', auth('ho'), wrap(async (req, res) => res.status(201).json(strip(await createRegion(req.body, null, req.user)))));
app.delete('/api/regions/:id', auth('ho'), wrap(async (req, res) => {
  const r = await RegionUser.findOne({ userId: req.params.id, ...inInst(req.user) });
  if (!r) throw new HttpError(404, 'Regional login not found.');
  await RegionUser.deleteMany({ userId: r.userId, ...inInst(req.user) });
  res.json({ ok: true, userId: r.userId });
}));
app.get('/api/geo', auth(), (req, res) => res.json({ zones: ZONES, zoneOfState: ZONE_OF_STATE, levels: LEVEL_LABEL }));

// ---------- Settings ----------
app.get('/api/settings', auth(), wrap(async (req, res) => res.json(publicSettings(await getSettings(instOf(req.user)), req.user))));
const MASK = '••••••';
function publicSettings(s, u) {
  const o = s.toObject ? s.toObject() : { ...s };
  const f = { ...(o.goldRateFeed || {}) };
  if (u.role !== 'ho') { o.goldRateFeed = { url: f.url ? 'configured' : '' }; } else if (f.headerValue) f.headerValue = MASK;
  if (u.role === 'ho') o.goldRateFeed = f;
  return o;
}
app.put('/api/settings', auth('ho'), wrap(async (req, res) => {
  const s = await getSettings(instOf(req.user));
  const b = req.body;
  if (b.approvalMode) s.approvalMode = b.approvalMode === 'ho_only' ? 'ho_only' : 'agency_with_ho_approval';
  if (b.maxValuerSharePct != null) { const p = num(b.maxValuerSharePct); if (!(p > 0 && p <= 100)) throw new HttpError(400, 'Maximum share must be between 1 and 100%.'); s.maxValuerSharePct = p; }
  if (b.valuerIdPrefix) s.valuerIdPrefix = String(b.valuerIdPrefix).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6) || 'VAL';
  if (b.agencyIdPrefix) s.agencyIdPrefix = String(b.agencyIdPrefix).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6) || 'AG';
  if (b.independentPayout) s.independentPayout = cleanPayout(b.independentPayout);
  const setNum = (k, label, min, max) => { if (b[k] == null || b[k] === '') return; const v = num(b[k]); if (!(v >= min && v <= max)) throw new HttpError(400, `${label} must be between ${min} and ${max}.`); s[k] = v; };
  setNum('declineCooldownHours', 'Pause after a decline (hours)', 0, 168);
  setNum('dispatchWaveSize', 'Valuers per round (quick request)', 1, 20);
  setNum('dispatchWaveSecs', 'Seconds before the next round (quick request)', 15, 600);
  setNum('blockAfterDeclines', 'Declines before blocking', 1, 50);
  setNum('lateGraceMins', 'Late arrival grace (minutes)', 0, 240);
  setNum('contractAlertDays', 'Contract alert (days)', 1, 365);
  setNum('auctionWeightTolPct', 'Auction weight tolerance (%)', 0, 50);
  setNum('auctionPurityTolPts', 'Auction purity tolerance (points)', 0, 50);
  setNum('auctionValueTolPct', 'Auction value tolerance (%)', 0, 90);
  if (b.loanDeskOn != null) s.loanDeskOn = b.loanDeskOn === true || b.loanDeskOn === 'true' || b.loanDeskOn === 'on';
  if (b.goldRateSource) s.goldRateSource = b.goldRateSource === 'feed' ? 'feed' : 'manual';
  if (b.goldRateFeed) {
    const f = b.goldRateFeed, old = s.goldRateFeed || {};
    const url = str(f.url);
    if (url) { checkFeedUrl(url); }
    s.goldRateFeed = { url, path: str(f.path).slice(0, 100), unit: f.unit === '10g' ? '10g' : 'g', purity: f.purity === '24' ? '24' : '22',
      headerName: str(f.headerName).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40), headerValue: f.headerValue === MASK ? old.headerValue || '' : str(f.headerValue).slice(0, 300) };
    s.markModified && s.markModified('goldRateFeed');
  }
  if (s.goldRateSource === 'feed' && !(s.goldRateFeed && s.goldRateFeed.url)) throw new HttpError(400, 'Enter the rate feed URL, or keep the gold rate as typed in by head office.');
  setNum('ltvUpTo1', 'LTV band 1 up to (₹)', 1000, 100000000);
  setNum('ltvUpTo2', 'LTV band 2 up to (₹)', 1000, 100000000);
  setNum('ltvPct1', 'LTV band 1 (%)', 1, 90); setNum('ltvPct2', 'LTV band 2 (%)', 1, 90); setNum('ltvPct3', 'LTV above band 2 (%)', 1, 90);
  if (s.ltvUpTo2 <= s.ltvUpTo1) throw new HttpError(400, 'LTV band 2 must end above band 1.');
  setNum('glInterestPct', 'Interest rate (% a year)', 0, 36);
  setNum('glPenalPct', 'Penal interest (% a year)', 0, 24);
  setNum('glProcessingFeePct', 'Processing fee (%)', 0, 5);
  setNum('glTenureMonths', 'Default tenure (months)', 1, 36);
  setNum('glNoticeDays', 'Auction notice (days)', 7, 180);
  if (b.loanNoMode) s.loanNoMode = ['auto', 'manual', 'both'].includes(b.loanNoMode) ? b.loanNoMode : 'both';
  if (b.loanNoPrefix != null && b.loanNoPrefix !== '') s.loanNoPrefix = String(b.loanNoPrefix).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || 'GL';
  await s.save();
  res.json(publicSettings(s, req.user));
}));

// ---------- Directory ----------
app.get('/api/branches', auth(), wrap(async (req, res) => {
  const u = req.user;
  let q = u.role === 'region' ? branchFilter(u) : inInst(u); // a GLO still needs the branch list for names
  if (u.role === 'valuer') { const me = await Valuer.findOne({ sysId: u.id }); q = { instId: { $in: me ? lendersOf(me) : [instOf(u)] } }; } // a shared valuer sees every lender's branch names
  res.json(await Branch.find(q).sort({ branchCode: 1 }));
}));
app.get('/api/glos', auth(), wrap(async (req, res) => {
  const u = req.user, q = inInst(u);
  if (u.role === 'region') q.allocatedBranchCode = { $in: await regionBranchCodes(u) };
  res.json((await GloUser.find(q).sort({ employeeId: 1 })).map(strip));
}));
app.get('/api/agencies', auth(), wrap(async (req, res) => {
  const docs = await Agency.find(inInst(req.user)).sort({ agencyId: 1 });
  res.json(docs.map(d => { const o = strip(d); if (!['ho', 'agency'].includes(req.user.role) || (req.user.role === 'agency' && o.agencyId !== req.user.id)) { delete o.payout; delete o.gstin; delete o.pan; } return o; }));
}));
app.get('/api/valuers', auth(), wrap(async (req, res) => {
  const u = req.user;
  const filter = u.role === 'agency' ? { agencyId: u.id } : valuerInInst(u);
  let docs = await Valuer.find(filter).sort({ sysId: 1 });
  if (u.role === 'glo' || u.role === 'valuer') docs = docs.filter(bookable);
  const names = Object.fromEntries((await Institution.find({})).map(i => [i.instId, i.name]));
  const inst = instOf(u);
  res.json(docs.map(d => { const o = strip(d); o.instIds = lendersOf(d); o.homeLender = (d.instId || DEFAULT_INST) === inst; o.lenders = o.instIds.map(id => ({ instId: id, name: names[id] || id, home: id === (d.instId || DEFAULT_INST) }));
    if (!o.homeLender && u.role !== 'agency') { delete o.kycIdNumber; o.branchCodes = (o.branchCodes || []); } return o; }));
}));
// View an uploaded document (HO, or the agency that owns it)
app.get('/api/docs/:kind/:id/:field', auth('ho', 'agency'), wrap(async (req, res) => {
  const { kind, id, field } = req.params;
  let doc = null;
  if (kind === 'valuer' && ['kycDoc', 'authorityLetter'].includes(field)) doc = await Valuer.findOne({ sysId: id });
  if (kind === 'agency' && field === 'agreementDoc') doc = await Agency.findOne({ agencyId: id });
  if (!doc || !doc[field] || (doc.instId || DEFAULT_INST) !== instOf(req.user)) throw new HttpError(404, 'Document not found.'); // documents stay with the lender that collected them
  if (req.user.role === 'agency' && (doc.agencyId !== req.user.id)) throw new HttpError(403, 'You cannot view this document.');
  res.json({ dataUrl: doc[field] });
}));

// ---------- Onboarding: branches, GLOs and agencies (HO only) ----------
const str = v => String(v ?? '').trim();
async function createBranch(b, s, user) {
  const code = str(b.branchCode).toUpperCase(), name = str(b.branchName);
  if (!code || !name) throw new HttpError(400, 'Branch code and branch name are required.');
  let location = b.location;
  if (!location || !Array.isArray(location.coordinates)) {
    const lat = num(b.lat), lng = num(b.lng);
    if (!(lat > -90 && lat < 90 && lng > -180 && lng < 180) || (!lat && !lng)) throw new HttpError(400, `Location missing for ${name}. Give latitude and longitude, or an address that can be found on the map.`);
    location = { type: 'Point', coordinates: [lng, lat] };
  }
  const geo = geoFields(b);
  if (await Branch.findOne({ branchCode: code })) throw new HttpError(409, `Branch code ${code} already exists.`);
  const inst = await institutionOf(instOf(user));
  return Branch.create({ branchCode: code, branchName: name, instId: inst.instId, bankName: inst.name, locality: str(b.locality), ...geo, address: str(b.address), location,
    geofenceRadiusThreshold: str(b.geofenceRadiusThreshold) || '50', operatingHoursWindow: str(b.operatingHoursWindow) });
}
async function createGlo(b, s, user) {
  const id = str(b.employeeId).toUpperCase(), name = str(b.fullName), branchCode = str(b.allocatedBranchCode || b.branchCode).toUpperCase();
  if (!id || !name) throw new HttpError(400, 'Employee ID and full name are required.');
  if (!branchCode || !(await Branch.findOne({ branchCode, ...inInst(user) }))) throw new HttpError(400, `Branch ${branchCode || '(blank)'} not found. Add the branch first.`);
  if (await GloUser.findOne({ employeeId: id })) throw new HttpError(409, `Employee ID ${id} already exists.`);
  return GloUser.create({ employeeId: id, fullName: name, instId: instOf(user), contactMobile: str(b.contactMobile), email: str(b.email), roleDesignation: str(b.roleDesignation) || 'Primary GLO',
    allocatedBranchCode: branchCode, passwordHash: hashPassword(b.password || DEFAULT_PASSWORD) });
}
// Payout grid from flat spreadsheet columns: payoutMode, disbursedPerCase, percent, notInterestedPerCase, rejectedPerCase, slabs "100000:250|500000:450"
function payoutFromRow(b) {
  if (b.payout) return b.payout;
  const m = str(b.payoutMode).toLowerCase();
  const mode = /slab/.test(m) ? 'slab' : /%|percent/.test(m) ? 'percent' : 'per_case';
  const slabs = str(b.slabs).split(/[|;]/).map(x => x.split(/[:=]/).map(y => y.trim())).filter(x => x[0]).map(([upTo, amount]) => ({ upTo, amount }));
  return { mode, disbursedPerCase: b.disbursedPerCase, percent: b.percent, notInterestedPerCase: b.notInterestedPerCase, rejectedPerCase: b.rejectedPerCase, slabs };
}
async function createAgency(b, s, user) {
  if (!str(b.agencyName)) throw new HttpError(400, 'Agency name is required.');
  const agencyId = str(b.agencyId).toUpperCase() || await nextId(Agency, 'agencyId', s.agencyIdPrefix, 2);
  if (await Agency.findOne({ agencyId })) throw new HttpError(409, `Agency ID ${agencyId} already exists.`);
  return Agency.create({
    agencyId, agencyName: str(b.agencyName), instId: instOf(user), officerName: str(b.officerName), contactMobile: str(b.contactMobile), email: str(b.email),
    gstin: str(b.gstin).toUpperCase(), pan: str(b.pan).toUpperCase(), address: str(b.address), cities: list(b.cities),
    payout: cleanPayout(payoutFromRow(b)), agreementDoc: fileField(b.agreementDoc, 'Agreement'), agreementName: b.agreementName, contractExpiry: dateField(b.contractExpiry, 'Contract expiry date'),
    passwordHash: hashPassword(b.password || DEFAULT_PASSWORD)
  });
}
app.post('/api/branches', auth('ho'), wrap(async (req, res) => res.status(201).json(await createBranch(req.body, null, req.user))));
app.post('/api/glos', auth('ho'), wrap(async (req, res) => res.status(201).json(strip(await createGlo(req.body, null, req.user)))));
app.post('/api/agencies', auth('ho'), wrap(async (req, res) => res.status(201).json(strip(await createAgency(req.body, await getSettings(instOf(req.user)), req.user)))));
// Bulk upload of branches, GLOs or agencies (rows already parsed from Excel/CSV in the browser)
app.post('/api/bulk/:kind', auth('ho'), wrap(async (req, res) => {
  const make = { branches: createBranch, glos: createGlo, agencies: createAgency, regions: createRegion }[req.params.kind];
  if (!make) throw new HttpError(404, 'Unknown upload type.');
  const s = await getSettings(instOf(req.user));
  const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 500) : [];
  if (!rows.length) throw new HttpError(400, 'The file has no rows.');
  const created = [], errors = [];
  for (let i = 0; i < rows.length; i++) {
    try { const d = await make(rows[i], s, req.user); created.push(d.branchCode || d.employeeId || d.agencyId || d.userId); }
    catch (e) { errors.push({ row: rows[i]._row || i + 2, name: str(rows[i].branchName || rows[i].fullName || rows[i].agencyName || rows[i].branchCode || rows[i].employeeId || rows[i].area), message: e.code === 11000 ? 'This ID already exists.' : e.message }); }
  }
  res.json({ created, errors });
}));
app.put('/api/agencies/:id/payout', auth('ho'), wrap(async (req, res) => {
  const a = await Agency.findOne({ agencyId: req.params.id, ...inInst(req.user) });
  if (!a) throw new HttpError(404, 'Agency not found.');
  a.payout = cleanPayout(req.body); await a.save();
  res.json(strip(a));
}));

app.put('/api/agencies/:id/contract', auth('ho'), wrap(async (req, res) => {
  const a = await Agency.findOne({ agencyId: req.params.id, ...inInst(req.user) });
  if (!a) throw new HttpError(404, 'Agency not found.');
  const d = dateField(req.body.contractExpiry, 'Contract expiry date');
  if (!d) throw new HttpError(400, 'Enter the new contract expiry date.');
  a.contractExpiry = d;
  if (req.body.agreementDoc) { a.agreementDoc = fileField(req.body.agreementDoc, 'Agreement'); a.agreementName = req.body.agreementName; }
  await a.save();
  res.json(strip(a));
}));

// ---------- Onboarding: valuers (HO, or agency with HO approval) ----------
async function createValuer(user, b, s) {
  if (user.role === 'agency' && s.approvalMode === 'ho_only') throw new HttpError(403, 'Your bank adds valuers through head office. Please send the details to head office.');
  const lat = num(b.lat), lng = num(b.lng);
  if (!b.name || !String(b.name).trim()) throw new HttpError(400, 'Valuer name is required.');
  if (!(lat > -90 && lat < 90 && lng > -180 && lng < 180) || (!lat && !lng)) throw new HttpError(400, `Base location missing for ${b.name}. Enter an address and press Locate, or give latitude and longitude.`);
  const agencyId = user.role === 'agency' ? user.id : (b.agencyId || null);
  if (agencyId && !(await Agency.findOne({ agencyId, ...inInst(user) }))) throw new HttpError(400, `Agency ${agencyId} not found.`);
  // One person, one record: refuse if the same KYC ID or mobile is already active, here or with another lender
  const same = await findSamePerson(b);
  const live = same.find(v => v.active !== false && v.approval !== 'rejected');
  if (live && !servesInst(live, instOf(user))) throw new HttpError(409, `${b.name} is already on BookMyValuer as ${live.sysId} with another lender. ${user.role === 'ho' ? 'Use "Link a valuer from another lender" (Onboarding, Valuers) to add them to your branches with the same login.' : 'Ask your head office to link them, or ask the other lender to disengage them first.'}`);
  if (live) throw new HttpError(409, `${b.name} looks like ${live.name} (${live.sysId}), already registered ${await agencyLabel(live.agencyId)} (same ${kycKey(b.kycIdNumber) && kycKey(live.kycIdNumber) === kycKey(b.kycIdNumber) ? 'KYC ID' : 'mobile number'}). A valuer can be with only one agency at a time; that agency or head office must disengage them first.`);
  const earlier = same.filter(v => v.active === false).sort((x, y) => new Date(x.disengagedAt || 0) - new Date(y.disengagedAt || 0));
  const sysId = String(b.sysId || '').trim() || await nextId(Valuer, 'sysId', s.valuerIdPrefix, 3);
  const pending = user.role === 'agency' && s.approvalMode === 'agency_with_ho_approval';
  const created = await Valuer.create({
    previousSysIds: [...new Set(earlier.flatMap(v => [...(v.previousSysIds || []), v.sysId]))],
    previousAgencies: [...new Set(earlier.flatMap(v => [...(v.previousAgencies || []), v.agencyId || 'INDEPENDENT']))],
    sysId, name: String(b.name).trim(), instId: instOf(user), instIds: [instOf(user)], contactMobile: b.contactMobile, email: b.email, baseAddress: b.baseAddress, lat, lng, agencyId,
    branchCodes: list(b.branchCodes), cities: list(b.cities), kycIdType: b.kycIdType, kycIdNumber: b.kycIdNumber,
    kycDoc: fileField(b.kycDoc, 'KYC copy'), authorityLetter: fileField(b.authorityLetter, 'Authority letter'),
    approval: pending ? 'pending' : 'approved', addedBy: `${user.role}:${user.id}`,
    approvedBy: pending ? undefined : `${user.role}:${user.id}`, approvedAt: pending ? undefined : new Date(),
    passwordHash: hashPassword(b.password || DEFAULT_PASSWORD)
  });
  for (const v of earlier) await Valuer.updateOne({ sysId: v.sysId }, { movedToSysId: sysId });
  return created;
}
app.post('/api/valuers', auth('ho', 'agency'), wrap(async (req, res) => {
  const s = await getSettings(instOf(req.user));
  const v = await createValuer(req.user, req.body, s);
  if (v.approval === 'pending') await notify([hoKey(req.user)], 'approval', 'Valuer waiting for approval', `${req.user.name} added ${v.name} (${v.sysId}). Review it under Onboarding, Approvals.`);
  res.status(201).json(strip(v));
}));
// Bulk upload from Excel/CSV (rows already parsed in the browser)
app.post('/api/valuers/bulk', auth('ho', 'agency'), wrap(async (req, res) => {
  const s = await getSettings(instOf(req.user));
  const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 500) : [];
  if (!rows.length) throw new HttpError(400, 'The file has no valuer rows.');
  const created = [], errors = [];
  for (let i = 0; i < rows.length; i++) {
    try { created.push(strip(await createValuer(req.user, rows[i], s)).sysId); }
    catch (e) { errors.push({ row: i + 2, name: rows[i].name || '', message: e.code === 11000 ? 'This valuer ID already exists.' : e.message }); }
    // later rows in the same file are checked against the rows already added
  }
  const pending = req.user.role === 'agency' && s.approvalMode === 'agency_with_ho_approval';
  if (created.length && pending) await notify([hoKey(req.user)], 'approval', 'Valuers waiting for approval', `${req.user.name} uploaded ${created.length} valuers. Review them under Onboarding, Approvals.`);
  res.json({ created, errors, pending });
}));
// home = the lender that added the valuer; a lender that only linked the valuer may change its own branch mapping or unlink
async function valuerForManager(req, allowLinked = false) {
  const v = await Valuer.findOne({ sysId: req.params.id });
  if (!v || !servesInst(v, instOf(req.user))) throw new HttpError(404, 'Valuer not found.');
  const home = (v.instId || DEFAULT_INST) === instOf(req.user);
  if (!home && !allowLinked) throw new HttpError(403, `${v.name} (${v.sysId}) was added by another lender, which approves and disengages them. You can change which of your branches they serve, or unlink them.`);
  req.isHomeLender = home;
  if (req.user.role === 'agency' && v.agencyId !== req.user.id) throw new HttpError(403, 'This valuer is not in your agency.');
  return v;
}
app.post('/api/valuers/:id/approve', auth('ho'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  v.approval = 'approved'; v.approvedBy = `ho:${req.user.id}`; v.approvedAt = new Date(); v.rejectReason = undefined; await v.save();
  await notify([v.agencyId && `agency:${v.agencyId}`], 'approved', 'Valuer approved', `${v.name} (${v.sysId}) is approved and now visible to branches.`);
  res.json(strip(v));
}));
app.post('/api/valuers/:id/reject', auth('ho'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  v.approval = 'rejected'; v.rejectReason = String(req.body.reason || '').slice(0, 300); await v.save();
  await notify([v.agencyId && `agency:${v.agencyId}`], 'rejected', 'Valuer not approved', `${v.name} (${v.sysId}) was not approved${v.rejectReason ? ': ' + v.rejectReason : '.'}`);
  res.json(strip(v));
}));
app.post('/api/valuers/:id/disengage', auth('ho', 'agency'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  if (v.status === 'engaged') throw new HttpError(400, `${v.name} is on a job. Disengage after it is finished.`);
  v.active = false; v.status = 'offline'; v.disengagedReason = String(req.body.reason || '').slice(0, 300); v.disengagedAt = new Date(); await v.save();
  await notify([req.user.role === 'ho' ? null : hoKey(req.user), v.agencyId && `agency:${v.agencyId}`].filter(k => k && k !== `${req.user.role}:${req.user.id}`), 'disengaged', 'Valuer disengaged',
    `${req.user.name} disengaged ${v.name} (${v.sysId})${v.disengagedReason ? ': ' + v.disengagedReason : '.'}`);
  res.json(strip(v));
}));
app.post('/api/valuers/:id/reengage', auth('ho'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  const live = (await findSamePerson(v, v.sysId)).find(x => x.active !== false && x.approval !== 'rejected');
  if (live) throw new HttpError(409, `${v.name} is now registered as ${live.sysId} ${await agencyLabel(live.agencyId)}. Disengage that record first.`);
  v.active = true; v.status = 'available'; v.disengagedReason = undefined; v.disengagedAt = undefined; await v.save();
  res.json(strip(v));
}));
app.put('/api/valuers/:id/mapping', auth('ho', 'agency'), wrap(async (req, res) => {
  const v = await valuerForManager(req, true);
  // each lender sets only its own branches; codes for the other lenders' branches are kept
  const mine = await instBranchCodes(instOf(req.user));
  const wanted = list(req.body.branchCodes).map(c => c.toUpperCase());
  const bad = wanted.filter(c => !mine.has(c));
  if (bad.length) throw new HttpError(400, `Branch ${bad.join(', ')} not found.`);
  v.branchCodes = [...(v.branchCodes || []).filter(c => !mine.has(c)), ...wanted];
  if (req.isHomeLender) v.cities = list(req.body.cities); // cities stay with the home lender
  await v.save();
  res.json(strip(v));
}));
// Link a valuer who already works for another lender: same person, same login, now also offered to this lender's branches.
// Two of valuer ID, mobile and KYC ID number must match, so a lender can only link someone it knows.
app.post('/api/valuers/link', auth('ho'), wrap(async (req, res) => {
  const inst = instOf(req.user), b = req.body;
  const id = str(b.sysId).toUpperCase(), m = mobileKey(b.contactMobile), k = kycKey(b.kycIdNumber);
  const score = v => (id && v.sysId === id ? 1 : 0) + (m && mobileKey(v.contactMobile) === m ? 1 : 0) + (k && kycKey(v.kycIdNumber) === k ? 1 : 0);
  const v = (await Valuer.find({ active: { $ne: false }, approval: 'approved' })).find(x => score(x) >= 2);
  if (!v) throw new HttpError(404, 'No active valuer matches. Give two of: valuer ID, mobile number, KYC ID number (as registered with the other lender).');
  if (servesInst(v, inst)) throw new HttpError(409, `${v.name} (${v.sysId}) already works for you.`);
  const mine = await instBranchCodes(inst);
  const codes = list(b.branchCodes).map(c => c.toUpperCase());
  const bad = codes.filter(c => !mine.has(c));
  if (bad.length) throw new HttpError(400, `Branch ${bad.join(', ')} not found.`);
  v.instIds = [...lendersOf(v), inst]; v.branchCodes = [...(v.branchCodes || []), ...codes]; await v.save();
  const lender = await institutionOf(inst);
  await notify([`valuer:${v.sysId}`, hoKey({ instId: v.instId })], 'linked', 'Valuer linked to another lender', `${lender.name} added ${v.name} (${v.sysId}) to its branches. The valuer will get requests from both, with the same login.`);
  res.json(strip(v));
}));
app.post('/api/valuers/:id/unlink', auth('ho'), wrap(async (req, res) => {
  const v = await valuerForManager(req, true), inst = instOf(req.user);
  if (req.isHomeLender) throw new HttpError(400, 'This valuer was added by you. Disengage them instead.');
  if (v.status === 'engaged' && await Booking.findOne({ valuerSysId: v.sysId, instId: inst, status: { $in: ['requested', 'accepted', 'arrived', 'in_progress'] } })) throw new HttpError(400, `${v.name} is on a job at one of your branches. Unlink after it is finished.`);
  const mine = await instBranchCodes(inst);
  v.instIds = lendersOf(v).filter(x => x !== inst); v.branchCodes = (v.branchCodes || []).filter(c => !mine.has(c)); await v.save();
  res.json({ ok: true, sysId: v.sysId });
}));

// ---------- Matching: valuers near the GLO's branch ----------
app.get('/api/matches', auth('glo'), wrap(async (req, res) => {
  const branch = await Branch.findOne({ branchCode: req.user.branchCode });
  if (!branch) return res.status(400).json({ message: 'Your branch was not found.' });
  const c = await candidatesFor(branch);
  const rated = await Booking.aggregate([{ $match: { rating: { $gte: 1 }, ...inInst(req.user) } }, { $group: { _id: '$valuerSysId', avg: { $avg: '$rating' }, n: { $sum: 1 } } }]);
  const ratingMap = Object.fromEntries(rated.map(r => [r._id, r]));
  const s = await getSettings(instOf(req.user));
  res.json({ branch, hiddenAfterRejection: c.hidden, declineCooldownHours: s.declineCooldownHours, valuers: c.list.map(({ v, distanceKm, blacklisted }) => ({
    ...strip(v), distanceKm, blacklisted, avgRating: ratingMap[v.sysId] ? ratingMap[v.sysId].avg : null, ratingCount: ratingMap[v.sysId] ? ratingMap[v.sysId].n : 0
  })) });
}));

// ---------- Bookings ----------
app.get('/api/bookings', auth(), wrap(async (req, res) => {
  const u = req.user;
  const filter = await bookingFilter(u);
  const rows = await Booking.find(filter).select('-checkinPhoto').sort({ requestedAt: -1 }).limit(1000).lean();
  const [glos, branches] = await Promise.all([GloUser.find({ employeeId: { $in: [...new Set(rows.map(b => b.gloId))] } }).select('employeeId fullName').lean(), Branch.find({ branchCode: { $in: [...new Set(rows.map(b => b.branchCode))] } }).select('branchCode bankName').lean()]);
  const gloName = Object.fromEntries(glos.map(g => [g.employeeId, g.fullName]));
  const bankName = Object.fromEntries(branches.map(b => [b.branchCode, b.bankName || u.instName || DEMO_BANK]));
  // valuers: flag cases whose lender runs the gold loan desk, so the valuation is taken item by item
  const desk = {};
  if (u.role === 'valuer') for (const inst of new Set(rows.filter(b => ACTIVE_FOR_DESK.includes(b.status)).map(b => b.instId || DEFAULT_INST))) desk[inst] = !!(await getSettings(inst)).loanDeskOn;
  // valuers: how far a quick-request branch is from them; everyone else: who else it was offered to stays internal
  let offerKm = {};
  if (u.role === 'valuer' && rows.some(b => !b.valuerSysId)) {
    const me = await Valuer.findOne({ sysId: u.id }).lean();
    const brs = await Branch.find({ branchCode: { $in: [...new Set(rows.filter(b => !b.valuerSysId).map(b => b.branchCode))] } }).lean();
    for (const br of brs) offerKm[br.branchCode] = me && me.lat != null ? Math.round(km(br.location.coordinates[1], br.location.coordinates[0], me.lat, me.lng) * 100) / 100 : null;
  }
  res.json(rows.map(b => {
    const o = { ...b, gloName: gloName[b.gloId] || b.gloId, bankName: bankName[b.branchCode] || DEMO_BANK, loanDesk: desk[b.instId || DEFAULT_INST] || undefined };
    if (u.role === 'valuer' && !b.valuerSysId) { o.distanceKm = offerKm[b.branchCode]; o.isOffer = true; delete o.offeredTo; delete o.triedSysIds; delete o.passedSysIds; delete o.nearestValuerSysId; delete o.nearestDistanceKm; }
    if (u.role !== 'valuer') o.offeredCount = (b.offeredTo || []).length;
    return o;
  }));
}));
const ACTIVE_FOR_DESK = ['requested', 'accepted', 'arrived', 'in_progress'];

app.post('/api/bookings', auth('glo'), wrap(async (req, res) => {
  const { valuerSysId, lan, repeatOf, customerName } = req.body;
  const branch = await Branch.findOne({ branchCode: req.user.branchCode });
  if (!branch) throw new HttpError(400, 'Your branch was not found.');
  if (req.body.mode === 'quick') return createQuickRequest(req, res, branch);
  const v = await Valuer.findOne({ sysId: valuerSysId });
  if (!v || !bookable(v) || !servesInst(v, branch.instId) || !servesBranch(v, branch, await instBranchCodes(branch.instId))) throw new HttpError(400, 'This valuer is not available for your branch.');
  // a valuer shared from another lender works directly for this lender: their agency there is not this lender's agency
  const vAgency = v.agencyId ? await Agency.findOne({ agencyId: v.agencyId }) : null;
  const agencyId = vAgency && (vAgency.instId || DEFAULT_INST) === (branch.instId || DEFAULT_INST) ? v.agencyId : null;
  if (v.status !== 'available' || isPaused(v)) throw new HttpError(400, `${v.name} is not available right now.`);
  if (v.blacklistedBranchCodes.includes(branch.branchCode)) throw new HttpError(400, 'This valuer is blocked for your branch.');
  // Record whether the GLO picked the nearest available valuer (for risk & compliance)
  const c = await candidatesFor(branch);
  const avail = c.list.filter(x => x.v.status === 'available' && !x.blacklisted);
  const rank = avail.findIndex(x => x.v.sysId === v.sysId) + 1;
  const [bLng, bLat] = branch.location.coordinates;
  const booking = await Booking.create({
    bookingId: 'BK-' + Math.floor(100000 + Math.random() * 900000), refId: await nextRefId(), repeatOf: repeatOf || undefined, instId: branch.instId || DEFAULT_INST,
    branchCode: branch.branchCode, gloId: req.user.id, valuerSysId: v.sysId, agencyId,
    lan: String(lan || '').trim(), customerName: String(customerName || '').trim().slice(0, 120) || undefined, distanceKm: Math.round(km(bLat, bLng, v.lat, v.lng) * 100) / 100,
    pickedRank: rank || null, nearestValuerSysId: avail[0] && avail[0].v.sysId, nearestDistanceKm: avail[0] && Math.round(avail[0].distanceKm * 100) / 100
  });
  v.status = 'engaged'; await v.save();
  await notify([`valuer:${v.sysId}`, agencyId && `agency:${agencyId}`, hoKey(req.user)], 'requested', 'New valuation request',
    `${branch.bankName || DEMO_BANK}, ${branch.branchName}: ${tag(booking)}, ${booking.distanceKm} km away. Requested by ${req.user.name}.`, booking.bookingId);
  await notify([`glo:${req.user.id}`], 'sent', 'Request sent', `${tag(booking)} sent to ${v.name}. Waiting for them to accept.`, booking.bookingId);
  res.status(201).json(booking);
}));

// ---------- Quick requests (v14): offer to the nearest valuers in rounds, first to accept gets it ----------
const bookingLocks = new Map();
function withBookingLock(id, fn) { // one change at a time per booking (two valuers accepting at once)
  const prev = bookingLocks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  bookingLocks.set(id, run.catch(() => {}).then(() => { if (bookingLocks.get(id) === run) bookingLocks.delete(id); }));
  return run;
}
// The next round: the nearest available valuers not offered this request yet
async function nextRound(branch, tried, size) {
  const c = await candidatesFor(branch);
  return c.list.filter(x => x.v.status === 'available' && !x.blacklisted && !tried.includes(x.v.sysId)).slice(0, size);
}
async function offerRound(b, branch, picks, req) {
  const [bLng, bLat] = branch.location.coordinates;
  b.offeredTo = [...(b.offeredTo || []), ...picks.map(x => x.v.sysId)];
  b.triedSysIds = [...(b.triedSysIds || []), ...picks.map(x => x.v.sysId)];
  b.dispatchWave = (b.dispatchWave || 0) + 1; b.waveStartedAt = new Date();
  await b.save();
  for (const x of picks) await notify([`valuer:${x.v.sysId}`], 'requested', 'New request: first to accept gets it',
    `${branch.bankName || DEMO_BANK}, ${branch.branchName}: ${tag(b)}, ${Math.round(km(bLat, bLng, x.v.lat, x.v.lng) * 10) / 10} km away. Sent to several valuers; the first to accept gets it.`, b.bookingId);
}
async function createQuickRequest(req, res, branch) {
  const s = await getSettings(branch.instId);
  const size = s.dispatchWaveSize || 5;
  const picks = await nextRound(branch, [], size);
  if (!picks.length) throw new HttpError(400, 'No valuers are available near your branch right now.');
  const b = await Booking.create({
    bookingId: 'BK-' + Math.floor(100000 + Math.random() * 900000), refId: await nextRefId(), repeatOf: req.body.repeatOf || undefined, instId: branch.instId || DEFAULT_INST,
    branchCode: branch.branchCode, gloId: req.user.id, lan: String(req.body.lan || '').trim(), customerName: String(req.body.customerName || '').trim().slice(0, 120) || undefined,
    dispatchMode: 'quick', nearestValuerSysId: picks[0].v.sysId, nearestDistanceKm: Math.round(picks[0].distanceKm * 100) / 100, offeredTo: [], triedSysIds: [], passedSysIds: [], dispatchWave: 0
  });
  await offerRound(b, branch, picks, req);
  await notify([hoKey(req.user)], 'requested', 'New valuation request', `${branch.branchName}: ${tag(b)} sent to the ${picks.length} nearest valuers by ${req.user.name}.`, b.bookingId);
  await notify([`glo:${req.user.id}`], 'sent', 'Request sent', `${tag(b)} sent to the ${picks.length} nearest valuer${picks.length === 1 ? '' : 's'}. The first to accept gets it; if nobody answers in ${s.dispatchWaveSecs || 60} seconds it goes to the next ${size}.`, b.bookingId);
  res.status(201).json(b);
}
// Called every few seconds: move unanswered quick requests on to the next round, or give up when no one is left
async function advanceQuickRequests() {
  const open = await Booking.find({ status: 'requested', dispatchMode: 'quick' });
  for (const b0 of open) {
    const s = await getSettings(b0.instId);
    if (Date.now() - new Date(b0.waveStartedAt).getTime() < (s.dispatchWaveSecs || 60) * 1000) continue;
    await withBookingLock(b0.bookingId, async () => {
      const b = await Booking.findOne({ bookingId: b0.bookingId });
      if (!b || b.status !== 'requested' || b.valuerSysId) return;
      if (Date.now() - new Date(b.waveStartedAt).getTime() < (s.dispatchWaveSecs || 60) * 1000) return;
      await nextRoundOrEnd(b, s);
    });
  }
}
async function nextRoundOrEnd(b, s) {
  const branch = await Branch.findOne({ branchCode: b.branchCode });
  const picks = branch ? await nextRound(branch, b.triedSysIds || [], s.dispatchWaveSize || 5) : [];
  if (picks.length) {
    await offerRound(b, branch, picks);
    await notify([`glo:${b.gloId}`], 'sent', `Round ${b.dispatchWave}: sent to more valuers`, `No one has accepted ${tag(b)} yet, so it went to the next ${picks.length} nearest valuer${picks.length === 1 ? '' : 's'}.`, b.bookingId);
    return;
  }
  const left = b.offeredTo || [];
  Object.assign(b, { status: 'unassigned', offeredTo: [], dispatchEndedAt: new Date(), respondedAt: new Date() });
  await b.save();
  await notify([`glo:${b.gloId}`], 'rejected', 'No valuer accepted', `No valuer accepted ${tag(b)} after ${b.dispatchWave} round${b.dispatchWave === 1 ? '' : 's'}. Send it again, or pick a valuer yourself.`, b.bookingId);
  if (left.length) await notify(left.map(id => `valuer:${id}`), 'cancelled', 'Request closed', `${tag(b)} is no longer open.`, b.bookingId);
}
setInterval(() => { if (mongoose.connection.readyState === 1 || process.env.MONGODB_URI === 'test-fake') advanceQuickRequests().catch(e => console.error('Quick request rounds:', e.message)); }, 5000).unref();

async function loadForValuer(req) {
  const b = await Booking.findOne({ bookingId: req.params.id });
  if (!b) throw new HttpError(404, 'Booking not found.');
  if (b.dispatchMode === 'quick' && !b.valuerSysId && (b.triedSysIds || []).includes(req.user.id)) {
    if (b.status === 'requested' && (b.offeredTo || []).includes(req.user.id)) return b;
    throw new HttpError(400, b.status === 'requested' ? 'You passed on this request.' : 'This request is no longer open.');
  }
  if (b.dispatchMode === 'quick' && b.valuerSysId && b.valuerSysId !== req.user.id && (b.triedSysIds || []).includes(req.user.id)) throw new HttpError(400, 'Another valuer has already taken this request.');
  if (b.valuerSysId !== req.user.id) throw new HttpError(403, 'This booking is not assigned to you.');
  return b;
}
async function loadForGlo(req) {
  const b = await Booking.findOne({ bookingId: req.params.id, branchCode: req.user.branchCode });
  if (!b) throw new HttpError(404, 'Booking not found.');
  return b;
}
app.post('/api/bookings/:id/accept', auth('valuer'), wrap(async (req, res) => withBookingLock(req.params.id, async () => {
  const b = await loadForValuer(req);
  if (b.status !== 'requested') return res.status(400).json({ message: 'This request is no longer open.' });
  if (b.dispatchMode === 'quick' && !b.valuerSysId) {
    // first to accept gets it: assign now, as if the GLO had picked this valuer
    const v = await Valuer.findOne({ sysId: req.user.id });
    if (!v || !bookable(v) || v.status !== 'available' || isPaused(v)) throw new HttpError(400, 'You are not available for new requests right now.');
    const branch = await Branch.findOne({ branchCode: b.branchCode });
    const vAgency = v.agencyId ? await Agency.findOne({ agencyId: v.agencyId }) : null;
    const [bLng, bLat] = branch.location.coordinates;
    const others = (b.offeredTo || []).filter(id => id !== v.sysId);
    Object.assign(b, { valuerSysId: v.sysId, agencyId: vAgency && (vAgency.instId || DEFAULT_INST) === (b.instId || DEFAULT_INST) ? v.agencyId : null, distanceKm: Math.round(km(bLat, bLng, v.lat, v.lng) * 100) / 100, offeredTo: [], dispatchEndedAt: new Date() });
    v.status = 'engaged'; await v.save();
    if (others.length) await notify(others.map(id => `valuer:${id}`), 'cancelled', 'Request taken', `${tag(b)} was accepted by another valuer.`, b.bookingId);
  }
  const v = await Valuer.findOne({ sysId: b.valuerSysId });
  b.status = 'accepted'; b.respondedAt = b.acceptedAt = new Date(); b.etaMins = Number(req.body.etaMins) || null;
  b.startLat = v.lat; b.startLng = v.lng; b.trackingMode = req.body.trackingMode === 'gps' ? 'gps' : 'simulated';
  await b.save();
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'accepted', 'Valuer accepted',
    `${req.user.name} accepted ${tag(b)}${b.etaMins ? `, arriving in about ${b.etaMins} min` : ''}. Track them live on the map.`, b.bookingId);
  res.json(b);
})));
app.post('/api/bookings/:id/reject', auth('valuer'), wrap(async (req, res) => withBookingLock(req.params.id, async () => {
  const b = await loadForValuer(req);
  if (b.status !== 'requested') return res.status(400).json({ message: 'This request is no longer open.' });
  if (b.dispatchMode === 'quick' && !b.valuerSysId) {
    // passing on a quick request carries no penalty; if everyone offered has passed, go to the next round at once
    b.offeredTo = (b.offeredTo || []).filter(id => id !== req.user.id); b.passedSysIds = [...(b.passedSysIds || []), req.user.id];
    await b.save();
    if (!b.offeredTo.length) await nextRoundOrEnd(b, await getSettings(b.instId));
    return res.json({ ok: true, passed: true });
  }
  b.status = 'rejected'; b.respondedAt = new Date(); await b.save();
  await penaliseValuer(b);
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'rejected', 'Valuer declined',
    `${req.user.name} declined ${tag(b)}. Please book another valuer.`, b.bookingId);
  res.json(b);
})));
// A decline or a cancellation after accepting: pause the valuer for new requests, count it, block for the branch past the limit
async function penaliseValuer(b) {
  const s = await getSettings(b.instId);
  const pausedUntil = s.declineCooldownHours > 0 ? new Date(Date.now() + s.declineCooldownHours * 3600 * 1000) : null;
  const v = await Valuer.findOneAndUpdate({ sysId: b.valuerSysId }, { $inc: { rejectionsCount: 1 }, status: 'available', pausedUntil }, { new: true });
  if (v.rejectionsCount >= (s.blockAfterDeclines || 3)) await Valuer.updateOne({ sysId: v.sysId }, { $addToSet: { blacklistedBranchCodes: b.branchCode } });
  return v;
}
const CANCEL_OPEN = { valuer: ['accepted', 'arrived'], glo: ['requested', 'accepted', 'arrived'] };
// Either side can cancel before the valuation starts. A GLO cancelling because the valuer did not turn up records a no-show.
app.post('/api/bookings/:id/cancel', auth('valuer', 'glo'), wrap(async (req, res) => {
  const role = req.user.role;
  const b = role === 'valuer' ? await loadForValuer(req) : await loadForGlo(req);
  if (!CANCEL_OPEN[role].includes(b.status)) throw new HttpError(400, role === 'valuer' ? 'You can cancel only after accepting and before the valuation starts.' : 'This booking can no longer be cancelled.');
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!reason) throw new HttpError(400, 'Please give a reason for cancelling.');
  Object.assign(b, { status: role === 'valuer' ? 'cancelled_by_valuer' : 'cancelled_by_glo', cancelledAt: new Date(), cancelledBy: `${role}:${req.user.id}`, cancelReason: reason,
    noShow: role === 'glo' && /not (arriv|turn|come)|no.?show|late/i.test(reason) });
  if (!b.respondedAt) b.respondedAt = b.cancelledAt;
  await b.save();
  if (role === 'glo' && !b.valuerSysId) { // a quick request nobody has taken yet
    const left = b.offeredTo || []; b.offeredTo = []; await b.save();
    if (left.length) await notify(left.map(id => `valuer:${id}`), 'cancelled', 'Request closed', `${tag(b)} was cancelled by the branch.`, b.bookingId);
    return res.json(b);
  }
  if (role === 'valuer') await penaliseValuer(b);
  else await Valuer.updateOne({ sysId: b.valuerSysId }, { status: 'available' });
  const v = await Valuer.findOne({ sysId: b.valuerSysId });
  if (role === 'valuer') await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'cancelled', 'Valuer cancelled',
    `${v.name} cancelled ${tag(b)} after accepting: ${reason}. Please book another valuer.`, b.bookingId);
  else await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'cancelled', 'Booking cancelled by branch',
    `${req.user.name} cancelled ${tag(b)}${b.noShow ? ' because the valuer had not arrived' : ''}: ${reason}.`, b.bookingId);
  res.json(b);
}));
// Valuer submits the valuation: items, weights, optional karat, amount
app.post('/api/bookings/:id/complete', auth('valuer'), wrap(async (req, res) => {
  const b = await loadForValuer(req);
  if (b.status !== 'in_progress') return res.status(400).json({ message: 'Only a valuation in progress can be completed.' });
  const amount = num(req.body.valuationAmount), items = num(req.body.itemCount), gross = num(req.body.grossWeightG), stone = num(req.body.stoneWeightG || 0);
  const karatRaw = req.body.karat, karat = karatRaw === '' || karatRaw == null ? null : num(karatRaw);
  if (!(items >= 1) || !Number.isInteger(items)) return res.status(400).json({ message: 'Enter the number of items (1 or more).' });
  if (!(gross > 0)) return res.status(400).json({ message: 'Enter the gross weight in grams.' });
  if (isNaN(stone) || stone < 0 || stone >= gross) return res.status(400).json({ message: 'Stone weight must be less than the gross weight.' });
  if (karat != null && !(karat >= 1 && karat <= 24)) return res.status(400).json({ message: 'Karat must be between 1 and 24.' });
  if (!(amount > 0)) return res.status(400).json({ message: 'Enter the valuation amount.' });
  const stones = (Array.isArray(req.body.preciousStones) ? req.body.preciousStones : []).slice(0, 10)
    .map(x => ({ type: String(x.type || '').trim().slice(0, 40), weightCt: x.weightCt === '' || x.weightCt == null ? null : num(x.weightCt) })).filter(x => x.type && x.type !== 'None');
  if (stones.some(x => x.weightCt != null && !(x.weightCt > 0 && x.weightCt < 1000))) return res.status(400).json({ message: 'Precious stone weight must be in carats, more than 0.' });
  const net = Math.round((gross - stone) * 1000) / 1000;
  const lines = cleanItemLines(req.body.itemLines);
  if (lines) {
    const sum = k => Math.round(lines.reduce((t, x) => t + x[k], 0) * 1000) / 1000;
    if (sum('qty') !== items || Math.abs(sum('grossG') - gross) > 0.001 || Math.abs(sum('stoneG') - stone) > 0.001) throw new HttpError(400, 'The item-wise lines must add up to the number of items, gross weight and stone weight.');
  }
  Object.assign(b, { status: 'valued', valuationAmount: amount, itemCount: items, grossWeightG: gross, stoneWeightG: stone, netWeightG: net, karat, preciousStones: stones, itemLines: lines || undefined, valuedAt: new Date() });
  await b.save();
  await Valuer.updateOne({ sysId: b.valuerSysId }, { status: 'available' });
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'completed', 'Valuation submitted',
    `${req.user.name} valued ${tag(b)}: ${items} item${items === 1 ? '' : 's'}, net ${net} g${karat ? `, ${karat} karat` : ''}. Valuation ${inr(amount)}. Please close the case and rate the valuer.`, b.bookingId);
  res.json(b);
}));
// GLO closes the case: disbursed (with loan amount) or customer not interested. LAN is required here.
app.post('/api/bookings/:id/close', auth('glo'), wrap(async (req, res) => {
  const b = await loadForGlo(req);
  if (b.loanId && (await GoldLoan.findOne({ loanId: b.loanId, status: { $ne: 'cancelled' } }))) throw new HttpError(400, `A gold loan (${b.loanId}) is being made for this case on the loan desk. Finish or cancel it there.`);
  res.json(await closeBooking(b, req.user, req.body));
}));
async function closeBooking(b, user, body) {
  if (b.status !== 'valued') throw new HttpError(400, 'Only a valued case can be closed.');
  const outcome = ['not_interested', 'rejected'].includes(body.outcome) ? body.outcome : 'disbursed';
  const req = { body, user };
  const lan = String(req.body.lan || b.lan || '').trim();
  if (!lan) throw new HttpError(400, 'Enter the loan account or application number (LAN) to close the case.');
  const loanAmount = outcome === 'disbursed' ? num(req.body.loanAmount) : null;
  if (outcome === 'disbursed' && !(loanAmount > 0)) throw new HttpError(400, 'Enter the disbursed loan amount.');
  const s = await getSettings(b.instId);
  const agency = b.agencyId ? await Agency.findOne({ agencyId: b.agencyId }) : null;
  const fee = computeFee(agency ? agency.payout : s.independentPayout, outcome, loanAmount);
  Object.assign(b, { status: 'closed_' + outcome, lan, loanAmount, fee, closedAt: new Date(), closeReason: outcome === 'disbursed' ? undefined : String(req.body.reason || '').trim().slice(0, 200) || undefined });
  if (req.body.customerName) b.customerName = String(req.body.customerName).trim().slice(0, 120);
  await b.save();
  await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'closed', 'Case closed',
    `${req.user.name} closed ${tag(b)}: ${outcome === 'disbursed' ? `loan of ${inr(loanAmount)} disbursed` : outcome === 'rejected' ? 'loan rejected by the bank' : 'customer not interested'}. Fee ${inr(fee)}.`, b.bookingId);
  return b;
}
app.post('/api/bookings/:id/rate', auth('glo'), wrap(async (req, res) => {
  const b = await loadForGlo(req);
  if (!DONE.includes(b.status) && !(b.status === 'cancelled_by_glo' && b.noShow)) return res.status(400).json({ message: 'You can rate only after the valuation is done.' });
  const rating = Math.round(Number(req.body.rating));
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ message: 'Rating must be 1 to 5 stars.' });
  b.rating = rating; b.ratingComment = req.body.comment || ''; b.ratedAt = new Date(); await b.save();
  await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'rated', 'New rating',
    `${req.user.name} rated ${tag(b)} ${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}${b.ratingComment ? ': "' + b.ratingComment + '"' : ''}`, b.bookingId);
  res.json(b);
}));

// ---------- Live tracking ----------
async function loadBookingForViewer(req) {
  const b = await Booking.findOne({ bookingId: req.params.id });
  if (!b) throw new HttpError(404, 'Booking not found.');
  const u = req.user;
  const sameInst = (b.instId || DEFAULT_INST) === instOf(u);
  const allowed = (u.role === 'ho' && sameInst) || (u.role === 'region' && sameInst && (await regionBranchCodes(u)).includes(b.branchCode)) || (u.role === 'glo' && b.branchCode === u.branchCode) || (u.role === 'valuer' && b.valuerSysId === u.id) || (u.role === 'agency' && b.agencyId === u.id);
  if (!allowed) throw new HttpError(403, 'You cannot view this booking.');
  return b;
}
app.get('/api/bookings/:id/track', auth(), wrap(async (req, res) => {
  const b = await loadBookingForViewer(req);
  const [v, branch] = await Promise.all([b.valuerSysId ? Valuer.findOne({ sysId: b.valuerSysId }) : null, Branch.findOne({ branchCode: b.branchCode })]);
  if (!v) throw new HttpError(400, 'No valuer has accepted this request yet.');
  const pos = currentPosition(b, v, branch);
  const [bLng, bLat] = branch.location.coordinates;
  const distM = Math.round(km(pos.lat, pos.lng, bLat, bLng) * 1000);
  const remainingMins = b.status === 'accepted' && b.etaMins ? Math.max(0, Math.round(b.etaMins * (1 - pos.progress))) : null;
  // Running late? Minutes past the promised ETA (plus the bank's grace period)
  let overdueMins = null;
  if (b.status === 'accepted' && b.etaMins && b.acceptedAt) {
    const s = await getSettings(b.instId);
    const past = Math.floor((Date.now() - new Date(b.acceptedAt).getTime()) / 60000 - b.etaMins);
    if (past > (s.lateGraceMins || 0)) {
      overdueMins = past;
      if (!b.lateNotifiedAt) {
        b.lateNotifiedAt = new Date(); await b.save();
        await notify([`glo:${b.gloId}`, `valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'late', 'Valuer running late',
          `${v.name} is ${past} min past the promised arrival time for ${tag(b)}. The GLO can wait or cancel and book someone else.`, b.bookingId);
      }
    }
  }
  res.json({ status: b.status, valuer: { name: v.name, sysId: v.sysId, ...pos }, start: { lat: b.startLat, lng: b.startLng },
    branch: { name: branch.branchName, lat: bLat, lng: bLng, radiusM: Number(branch.geofenceRadiusThreshold) || 50 },
    distanceM: distM, insideGeofence: distM <= Math.max(Number(branch.geofenceRadiusThreshold) || 50, 100), remainingMins, overdueMins, trackingMode: b.trackingMode });
}));
// v17: the valuer app registers the phone for push alerts (one phone per login; a phone moves to whoever logs in on it)
app.post('/api/valuers/me/push', auth('valuer'), wrap(async (req, res) => {
  const t = String(req.body.token || '').trim();
  if (t.length < 20 || t.length > 4096) throw new HttpError(400, 'Not a valid push address.');
  const others = await Valuer.find({ pushTokens: t, sysId: { $ne: req.user.id } }).select('sysId').lean();
  for (const o of others) await removePushToken(o.sysId, t);
  const v = await Valuer.findOne({ sysId: req.user.id }).select('pushTokens').lean();
  const list = [t, ...((v && v.pushTokens) || []).filter(x => x !== t)].slice(0, 3);
  await Valuer.updateOne({ sysId: req.user.id }, { $set: { pushTokens: list } });
  res.json({ ok: true, push: !!fcm.cfg });
}));
app.post('/api/valuers/me/push/remove', auth('valuer'), wrap(async (req, res) => {
  await removePushToken(req.user.id, String(req.body.token || ''));
  res.json({ ok: true });
}));
app.post('/api/valuers/me/location', auth('valuer'), wrap(async (req, res) => {
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ message: 'Bad location.' });
  await Valuer.updateOne({ sysId: req.user.id }, { lastLat: lat, lastLng: lng, lastLocAt: new Date() });
  res.json({ ok: true });
}));

// ---------- Valuer first-login setup: eKYC + face ----------
app.post('/api/valuers/me/ekyc', auth('valuer'), wrap(async (req, res) => {
  const pan = String(req.body.pan || '').toUpperCase().trim(), last4 = String(req.body.aadhaarLast4 || '').trim();
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) throw new HttpError(400, 'Enter a valid PAN, for example ABCDE1234F.');
  if (!/^\d{4}$/.test(last4)) throw new HttpError(400, 'Enter the last 4 digits of your Aadhaar.');
  if (!req.body.consent) throw new HttpError(400, 'Please give consent for KYC verification.');
  // A verification provider (PAN / Aadhaar eKYC API) will be connected later. Until then the details are recorded for manual checking.
  await Valuer.updateOne({ sysId: req.user.id }, { ekyc: { status: 'self_declared', panMasked: pan.slice(0, 2) + '*****' + pan.slice(7), aadhaarLast4: last4, at: new Date() } });
  res.json({ ok: true, status: 'self_declared' });
}));
app.post('/api/valuers/me/face', auth('valuer'), wrap(async (req, res) => {
  const { photo, descriptor } = req.body;
  if (!photo || !Array.isArray(descriptor) || descriptor.length !== 128) return res.status(400).json({ message: 'No face found in the photo. Try again with your face centred and well lit.' });
  await Valuer.updateOne({ sysId: req.user.id }, { facePhoto: photo, faceDescriptor: descriptor.map(Number) });
  res.json({ ok: true });
}));
app.post('/api/valuers/:id/face', auth('ho', 'agency'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  const { photo, descriptor } = req.body;
  if (!photo || !Array.isArray(descriptor) || descriptor.length !== 128) return res.status(400).json({ message: 'No face found in the photo.' });
  v.facePhoto = photo; v.faceDescriptor = descriptor.map(Number); await v.save();
  res.json({ ok: true });
}));
// Valuer checks in at the branch: must be inside the geofence and the live selfie must match the registered face
app.post('/api/bookings/:id/checkin', auth('valuer'), wrap(async (req, res) => {
  const b = await loadForValuer(req);
  if (b.status !== 'accepted') return res.status(400).json({ message: b.status.startsWith('cancelled') ? 'This booking was cancelled.' : 'Check-in is only possible while you are on the way to the branch.' });
  const [v, branch] = await Promise.all([Valuer.findOne({ sysId: b.valuerSysId }), Branch.findOne({ branchCode: b.branchCode })]);
  if (!v.faceDescriptor || v.faceDescriptor.length !== 128) return res.status(400).json({ message: 'Register your face first (button at the top of your screen).' });
  const pos = currentPosition(b, v, branch);
  const [bLng, bLat] = branch.location.coordinates;
  const distM = Math.round(km(pos.lat, pos.lng, bLat, bLng) * 1000);
  const fence = Math.max(Number(branch.geofenceRadiusThreshold) || 50, 100);
  if (distM > fence) return res.status(400).json({ message: `You are ${distM >= 1000 ? (distM / 1000).toFixed(1) + ' km' : distM + ' m'} from ${branch.branchName}. Check in when you reach the branch.` });
  const d = faceDistance(v.faceDescriptor, req.body.descriptor);
  if (d == null) return res.status(400).json({ message: 'No face found in the photo. Try again with your face centred and well lit.' });
  b.faceAttempts = (b.faceAttempts || 0) + 1; b.faceDistance = Math.round(d * 1000) / 1000;
  const score = Math.max(0, Math.round((1 - d) * 100));
  if (d > FACE_MATCH_THRESHOLD) {
    await b.save();
    await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'face_failed', 'Face verification failed',
      `Check-in for ${tag(b)}: the face did not match ${v.name}'s registered photo (match ${score}%). Attempt ${b.faceAttempts}.`, b.bookingId);
    return res.status(400).json({ message: `Face did not match your registered photo (match ${score}%). Please try again.` });
  }
  b.status = 'arrived'; b.arrivedAt = new Date(); b.checkinPhoto = req.body.photo; b.checkinDistanceM = distM;
  if (b.etaMins && b.acceptedAt) b.lateByMins = Math.max(0, Math.round((b.arrivedAt - new Date(b.acceptedAt)) / 60000 - b.etaMins));
  await b.save();
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'arrived', 'Valuer arrived and verified',
    `${v.name} checked in at ${branch.branchName} for ${tag(b)}. Face match ${score}%. Please confirm the check-in to start the valuation.`, b.bookingId);
  res.json({ ok: true, score });
}));
app.get('/api/bookings/:id/checkin-review', auth('glo', 'ho'), wrap(async (req, res) => {
  const b = await loadBookingForViewer(req);
  const v = await Valuer.findOne({ sysId: b.valuerSysId });
  res.json({ bookingId: b.bookingId, valuerName: v.name, referencePhoto: v.facePhoto || null, checkinPhoto: b.checkinPhoto || null,
    score: b.faceDistance != null ? Math.max(0, Math.round((1 - b.faceDistance) * 100)) : null, attempts: b.faceAttempts, distanceM: b.checkinDistanceM, arrivedAt: b.arrivedAt, status: b.status });
}));
// GLO confirms the valuer's check-in and starts the valuation
app.post('/api/bookings/:id/confirm', auth('glo'), wrap(async (req, res) => {
  const b = await loadForGlo(req);
  if (b.status !== 'arrived') return res.status(400).json({ message: 'The valuer has not checked in yet.' });
  b.status = 'in_progress'; b.startedAt = new Date(); await b.save();
  await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, hoKey(req.user)], 'started', 'Check-in confirmed',
    `${req.user.name} confirmed the check-in for ${tag(b)}. Valuation in progress.`, b.bookingId);
  res.json(b);
}));

// ---------- Valuer availability ----------
app.post('/api/valuers/me/status', auth('valuer'), wrap(async (req, res) => {
  const status = req.body.status === 'offline' ? 'offline' : 'available';
  const v = await Valuer.findOne({ sysId: req.user.id });
  if (v.status === 'engaged') return res.status(400).json({ message: 'Finish your current valuation first.' });
  v.status = status; if (status === 'available') v.pausedUntil = undefined; await v.save();
  res.json(strip(v));
}));
app.get('/api/valuers/me', auth('valuer'), wrap(async (req, res) => res.json(strip(await Valuer.findOne({ sysId: req.user.id })))));

// ---------- Ratings summary ----------
const DONE = ['valued', 'closed_disbursed', 'closed_not_interested', 'closed_rejected', 'completed'];
const CLOSED = ['closed_disbursed', 'closed_not_interested', 'closed_rejected'];
app.get('/api/ratings', auth(), wrap(async (req, res) => {
  const match = { rating: { $gte: 1 }, ...inInst(req.user) };
  if (req.user.role === 'agency') match.agencyId = req.user.id;
  const rows = await Booking.aggregate([{ $match: match }, { $group: { _id: '$valuerSysId', avg: { $avg: '$rating' }, n: { $sum: 1 } } }]);
  const valuers = await Valuer.find(req.user.role === 'agency' ? { agencyId: req.user.id } : valuerInInst(req.user));
  const done = await Booking.aggregate([{ $match: { status: { $in: DONE }, ...inInst(req.user) } }, { $group: { _id: '$valuerSysId', n: { $sum: 1 } } }]);
  const map = Object.fromEntries(rows.map(r => [r._id, r]));
  const doneMap = Object.fromEntries(done.map(r => [r._id, r.n]));
  const s = await getSettings(instOf(req.user));
  const conduct = await Booking.find({ ...inInst(req.user), $or: [{ lateByMins: { $gt: s.lateGraceMins || 0 } }, { status: 'cancelled_by_valuer' }, { noShow: true }] }).select('valuerSysId lateByMins status noShow').lean();
  const cm = {};
  conduct.forEach(b => { const x = cm[b.valuerSysId] = cm[b.valuerSysId] || { late: 0, cancelled: 0, noShows: 0 };
    if (b.lateByMins > (s.lateGraceMins || 0)) x.late++; if (b.status === 'cancelled_by_valuer') x.cancelled++; if (b.noShow) x.noShows++; });
  res.json(valuers.filter(v => ['ho', 'region', 'agency'].includes(req.user.role) || bookable(v)).map(v => ({ sysId: v.sysId, name: v.name, agencyId: v.agencyId, avgRating: map[v.sysId] ? map[v.sysId].avg : null, ratingCount: map[v.sysId] ? map[v.sysId].n : 0, completed: doneMap[v.sysId] || 0, rejectionsCount: v.rejectionsCount, lateCount: (cm[v.sysId] || {}).late || 0, cancelledCount: (cm[v.sysId] || {}).cancelled || 0, noShowCount: (cm[v.sysId] || {}).noShows || 0 }))
    .sort((a, b) => (b.avgRating || 0) - (a.avgRating || 0) || b.ratingCount - a.ratingCount));
}));

// ---------- Risk & compliance ----------
app.get('/api/risk', auth('ho', 'region'), wrap(async (req, res) => {
  const s = await getSettings(instOf(req.user));
  const scope = await bookingFilter(req.user); // the institution, or the regional user's branches
  const from = req.query.from ? new Date(req.query.from) : null, to = req.query.to ? new Date(req.query.to) : null;
  const q = { ...scope, status: { $nin: ['rejected', 'cancelled_by_valuer', 'cancelled_by_glo', 'unassigned'] }, valuerSysId: { $nin: [null, ''] } };
  if (from || to) q.requestedAt = Object.assign({}, from ? { $gte: from } : {}, to ? { $lt: to } : {});
  const rows = await Booking.find(q).select('bookingId refId lan branchCode gloId valuerSysId pickedRank nearestValuerSysId nearestDistanceKm distanceKm requestedAt').lean();
  const range = { ...scope, ...(from || to ? { requestedAt: q.requestedAt } : {}) };
  const fields = 'bookingId refId lan branchCode gloId valuerSysId agencyId etaMins lateByMins acceptedAt arrivedAt cancelledAt cancelledBy cancelReason noShow status requestedAt';
  const late = await Booking.find({ ...range, lateByMins: { $gt: s.lateGraceMins || 0 } }).select(fields).sort({ requestedAt: -1 }).lean();
  const cancellations = await Booking.find({ ...range, status: { $in: ['cancelled_by_valuer', 'cancelled_by_glo'] } }).select(fields).sort({ requestedAt: -1 }).lean();
  const arrivedCount = await Booking.countDocuments({ ...range, arrivedAt: { $ne: null }, etaMins: { $gt: 0 } });
  const byBranch = {};
  rows.forEach(b => { const x = byBranch[b.branchCode] = byBranch[b.branchCode] || { total: 0, valuers: {} }; x.total++; x.valuers[b.valuerSysId] = (x.valuers[b.valuerSysId] || 0) + 1; });
  const concentration = Object.entries(byBranch).map(([branchCode, x]) => ({
    branchCode, total: x.total,
    valuers: Object.entries(x.valuers).map(([sysId, n]) => ({ sysId, cases: n, sharePct: Math.round(n * 1000 / x.total) / 10 })).sort((a, b) => b.cases - a.cases)
  })).sort((a, b) => b.total - a.total);
  const skipped = rows.filter(b => b.pickedRank > 1).sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt));
  const ranked = rows.filter(b => b.pickedRank >= 1);
  res.json({ maxValuerSharePct: s.maxValuerSharePct, lateGraceMins: s.lateGraceMins, late, cancellations, arrivedCount, onTimePct: arrivedCount ? Math.round((arrivedCount - late.length) * 100 / arrivedCount) : null, concentration, skipped, nearestPickedPct: ranked.length ? Math.round(ranked.filter(b => b.pickedRank === 1).length * 100 / ranked.length) : null, rankedCount: ranked.length });
}));

// ---------- Billing ----------
function istMonthRange(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(month || '');
  const now = new Date(Date.now() + IST_MS);
  const y = m ? +m[1] : now.getUTCFullYear(), mo = m ? +m[2] - 1 : now.getUTCMonth();
  return [new Date(Date.UTC(y, mo, 1) - IST_MS), new Date(Date.UTC(y, mo + 1, 1) - IST_MS)];
}
app.get('/api/billing', auth('ho', 'agency'), wrap(async (req, res) => {
  const [from, to] = istMonthRange(req.query.month);
  const q = { ...inInst(req.user), status: { $in: CLOSED }, closedAt: { $gte: from, $lt: to } };
  if (req.user.role === 'agency') q.agencyId = req.user.id;
  const rows = await Booking.find(q).select('-checkinPhoto').sort({ closedAt: 1 }).lean();
  const summary = {};
  rows.forEach(b => {
    const k = b.agencyId || 'INDEPENDENT';
    const x = summary[k] = summary[k] || { agencyId: b.agencyId || null, cases: 0, disbursed: 0, notInterested: 0, rejected: 0, loanTotal: 0, feeTotal: 0 };
    x.cases++; if (b.status === 'closed_disbursed') { x.disbursed++; x.loanTotal += b.loanAmount || 0; } else if (b.status === 'closed_rejected') x.rejected++; else x.notInterested++;
    x.feeTotal += b.fee || 0;
  });
  res.json({ from, to, rows, summary: Object.values(summary) });
}));

// ---------- Auction reconciliation: match an auction file to the cases in BookMyValuer ----------
const cleanKey = v => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const round = (n, d = 2) => n == null || !isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d;
// Purity as a % of pure gold: 0.83 -> 83, "22K" -> 91.67, 91.6 -> 91.6
function purityPct(v) {
  if (v == null || v === '') return null;
  const t = String(v).trim(), n = num(t);
  if (!isFinite(n) || n <= 0) return null;
  if (/k|kt|karat|carat|ct/i.test(t) || (n > 1 && n <= 24)) return round(n / 24 * 100);
  return round(n <= 1 ? n * 100 : n);
}
function auctionRow(r) {
  const n = k => { const x = num(r[k]); return r[k] === '' || r[k] == null || !isFinite(x) ? null : x; };
  let date = str(r.auctionDate);
  if (/^\d{5}(\.\d+)?$/.test(date)) date = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(date)) * 86400000).toISOString().slice(0, 10); // Excel date number
  else try { const d = dateField(date, 'Auction date'); if (d) date = new Date(d.getTime() + IST_MS).toISOString().slice(0, 10); } catch (e) {} // keep what was typed if it is not a date
  return { row: r._row, refId: str(r.refId), lan: str(r.lan) || str(r.applNo), auctionDate: date, amount: n('auctionAmount'),
    grossWeightG: n('grossWeightG'), stoneWeightG: n('stoneWeightG'), netWeightG: n('netWeightG'), purityPct: purityPct(r.purity != null && r.purity !== '' ? r.purity : r.karat),
    receivable: n('totalReceivable'), lot: str(r.lot), buyer: str(r.buyer), remarks: str(r.remarks), fileCustomer: str(r.customerName), fileBranch: str(r.branch) };
}
async function buildAuctionReport(rows, user) {
  const inst = instOf(user), s = await getSettings(inst);
  const bookings = await Booking.find({ instId: inst }).select('-checkinPhoto').lean();
  const byRef = {}, byLan = {};
  bookings.forEach(b => { if (b.refId) byRef[cleanKey(b.refId)] = b; if (b.lan) (byLan[cleanKey(b.lan)] = byLan[cleanKey(b.lan)] || []).push(b); });
  const [branches, glos, valuers, agencies] = await Promise.all([Branch.find({ instId: inst }).lean(), GloUser.find({ instId: inst }).lean(), Valuer.find({ instIds: inst }).lean(), Agency.find({}).lean()]);
  const nameOf = (list, k, v) => Object.fromEntries(list.map(x => [x[k], x[v]]));
  const bName = nameOf(branches, 'branchCode', 'branchName'), gName = nameOf(glos, 'employeeId', 'fullName'), vName = nameOf(valuers, 'sysId', 'name'), aName = nameOf(agencies, 'agencyId', 'agencyName');
  const seen = {}, out = [];
  for (const raw of rows) {
    const a = auctionRow(raw);
    const flags = [];
    let b = a.refId && byRef[cleanKey(a.refId)];
    let candidates = 0;
    if (!b && a.lan) {
      const list = byLan[cleanKey(a.lan)] || [];
      candidates = list.length;
      b = list.sort((x, y) => (y.status === 'closed_disbursed') - (x.status === 'closed_disbursed') || new Date(y.closedAt || y.requestedAt) - new Date(x.closedAt || x.requestedAt))[0];
    }
    if (a.amount == null) flags.push('no_amount');
    if (!b) { out.push({ ...a, match: 'not_found', flags: ['not_found', ...flags] }); continue; }
    if (candidates > 1) flags.push('multiple');
    if (seen[b.bookingId]) flags.push('duplicate_in_file');
    seen[b.bookingId] = true;
    if (b.status !== 'closed_disbursed') flags.push('not_disbursed');
    const valPurity = b.karat ? round(b.karat / 24 * 100) : null;
    const netDiff = a.netWeightG != null && b.netWeightG ? round(a.netWeightG - b.netWeightG, 3) : null;
    const netDiffPct = netDiff != null ? round(netDiff / b.netWeightG * 100, 1) : null;
    const purityDiff = a.purityPct != null && valPurity != null ? round(a.purityPct - valPurity, 1) : null;
    const vsValuation = a.amount != null && b.valuationAmount ? a.amount - b.valuationAmount : null;
    const vsValuationPct = vsValuation != null ? round(vsValuation / b.valuationAmount * 100, 1) : null;
    if (netDiffPct != null && netDiffPct < -(s.auctionWeightTolPct ?? 2)) flags.push('weight_short');
    if (purityDiff != null && purityDiff < -(s.auctionPurityTolPts ?? 3)) flags.push('purity_low');
    if (vsValuationPct != null && vsValuationPct < -(s.auctionValueTolPct ?? 20)) flags.push('value_low');
    if (a.receivable != null && a.amount != null && a.amount < a.receivable) flags.push('shortfall');
    const days = /^\d{4}-\d{2}-\d{2}$/.test(a.auctionDate) && b.valuedAt ? Math.round((new Date(a.auctionDate + 'T12:00:00+05:30') - new Date(b.valuedAt)) / 86400000) : null;
    out.push({ ...a, match: 'matched', flags, bookingId: b.bookingId, sysRefId: b.refId, sysLan: b.lan, status: b.status, customerName: b.customerName,
      branchCode: b.branchCode, branchName: bName[b.branchCode] || b.branchCode, gloId: b.gloId, gloName: gName[b.gloId] || b.gloId,
      valuerSysId: b.valuerSysId, valuerName: vName[b.valuerSysId] || b.valuerSysId, agencyId: b.agencyId || null, agencyName: b.agencyId ? aName[b.agencyId] || b.agencyId : 'Independent',
      requestedAt: b.requestedAt, valuedAt: b.valuedAt, closedAt: b.closedAt, itemCount: b.itemCount, valGrossWeightG: b.grossWeightG, valStoneWeightG: b.stoneWeightG, valNetWeightG: b.netWeightG,
      karat: b.karat, valPurityPct: valPurity, valuationAmount: b.valuationAmount, loanAmount: b.loanAmount, rating: b.rating, pickedRank: b.pickedRank, faceMatch: b.faceDistance != null ? Math.max(0, Math.round((1 - b.faceDistance) * 100)) : null,
      netDiffG: netDiff, netDiffPct, purityDiffPts: purityDiff, vsValuation, vsValuationPct, vsLoan: a.amount != null && b.loanAmount ? a.amount - b.loanAmount : null,
      shortfall: a.receivable != null && a.amount != null ? a.receivable - a.amount : null, daysValuedToAuction: isFinite(days) ? days : null });
  }
  const m = out.filter(r => r.match === 'matched'), sum = k => m.reduce((t, r) => t + (r[k] || 0), 0), has = f => out.filter(r => r.flags.includes(f)).length;
  const byValuer = {};
  m.forEach(r => { const x = byValuer[r.valuerSysId] = byValuer[r.valuerSysId] || { sysId: r.valuerSysId, name: r.valuerName, agencyName: r.agencyName, cases: 0, weightShort: 0, purityLow: 0, valueLow: 0, valuation: 0, auction: 0 };
    x.cases++; x.weightShort += r.flags.includes('weight_short'); x.purityLow += r.flags.includes('purity_low'); x.valueLow += r.flags.includes('value_low'); x.valuation += r.valuationAmount || 0; x.auction += r.amount || 0; });
  const summary = { rows: out.length, matched: m.length, notFound: has('not_found'), notDisbursed: has('not_disbursed'), weightShort: has('weight_short'), purityLow: has('purity_low'), valueLow: has('value_low'), shortfallCases: has('shortfall'),
    flagged: m.filter(r => r.flags.some(f => ['weight_short', 'purity_low'].includes(f))).length,
    valuationTotal: sum('valuationAmount'), loanTotal: sum('loanAmount'), auctionTotal: m.reduce((t, r) => t + (r.amount || 0), 0), receivableTotal: m.reduce((t, r) => t + (r.receivable || 0), 0), shortfallTotal: m.reduce((t, r) => t + Math.max(0, r.shortfall || 0), 0),
    tolerances: { weightPct: s.auctionWeightTolPct ?? 2, purityPts: s.auctionPurityTolPts ?? 3, valuePct: s.auctionValueTolPct ?? 20 },
    byValuer: Object.values(byValuer).map(x => ({ ...x, flags: x.weightShort + x.purityLow })).sort((p, q) => q.flags - p.flags || q.cases - p.cases) };
  return { rows: out, summary };
}
const auctionMark = (batchId, r) => ({ batchId, date: r.auctionDate, amount: r.amount, grossWeightG: r.grossWeightG, netWeightG: r.netWeightG, purityPct: r.purityPct, receivable: r.receivable, lot: r.lot, flags: r.flags });
app.post('/api/auctions', auth('ho'), wrap(async (req, res) => {
  const rows = (Array.isArray(req.body.rows) ? req.body.rows : []).slice(0, 5000).filter(r => r && (str(r.refId) || str(r.lan) || str(r.applNo)));
  if (!rows.length) throw new HttpError(400, 'No rows with a reference ID or LAN were found in the file.');
  const report = await buildAuctionReport(rows, req.user);
  const batch = await AuctionBatch.create({ batchId: 'AUC-' + Date.now().toString(36).toUpperCase(), instId: instOf(req.user), fileName: str(req.body.fileName).slice(0, 120) || 'auction file', uploadedBy: `${req.user.name} (${req.user.id})`, ...report });
  // remember the auction result on each matched case (shown in the case details)
  for (const r of report.rows.filter(x => x.match === 'matched')) await Booking.updateOne({ bookingId: r.bookingId }, { auction: auctionMark(batch.batchId, r) });
  res.status(201).json(batch);
}));
app.get('/api/auctions', auth('ho'), wrap(async (req, res) => res.json((await AuctionBatch.find(inInst(req.user)).select('-rows').sort({ uploadedAt: -1 }).lean()))));
app.get('/api/auctions/:id', auth('ho'), wrap(async (req, res) => {
  const b = await AuctionBatch.findOne({ batchId: req.params.id, ...inInst(req.user) }).lean();
  if (!b) throw new HttpError(404, 'Auction report not found.');
  res.json(b);
}));
app.delete('/api/auctions/:id', auth('ho'), wrap(async (req, res) => {
  const b = await AuctionBatch.findOne({ batchId: req.params.id, ...inInst(req.user) });
  if (!b) throw new HttpError(404, 'Auction report not found.');
  const cleared = (await Booking.find({ 'auction.batchId': b.batchId, ...inInst(req.user) }).select('bookingId').lean()).map(x => x.bookingId);
  await Booking.updateMany({ 'auction.batchId': b.batchId, ...inInst(req.user) }, { $unset: { auction: 1 } });
  await AuctionBatch.deleteMany({ batchId: b.batchId });
  // a case may also be in an older report: show that one again
  const older = await AuctionBatch.find(inInst(req.user)).sort({ uploadedAt: -1 }).lean();
  for (const id of cleared) { for (const ob of older) { const r = (ob.rows || []).find(x => x.bookingId === id && x.match === 'matched'); if (r) { await Booking.updateOne({ bookingId: id }, { auction: auctionMark(ob.batchId, r) }); break; } } }
  res.json({ ok: true });
}));

// ---------- Gold loan desk (v12): gold rate, eligibility, loan, OTP, sanction ----------
const istDay = (d = new Date()) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const roundTo = (n, step) => Math.floor(n / step) * step;
function cleanItemLines(v) {
  if (!Array.isArray(v) || !v.length) return null;
  if (v.length > 30) throw new HttpError(400, 'Up to 30 item lines.');
  return v.map((x, i) => {
    const desc = str(x.desc).slice(0, 60), qty = num(x.qty), grossG = num(x.grossG), stoneG = x.stoneG === '' || x.stoneG == null ? 0 : num(x.stoneG);
    const karat = x.karat === '' || x.karat == null ? null : num(x.karat);
    if (!desc) throw new HttpError(400, `Item line ${i + 1}: enter what the item is (e.g. chain, bangle).`);
    if (!(qty >= 1) || !Number.isInteger(qty)) throw new HttpError(400, `Item line ${i + 1}: number of pieces must be 1 or more.`);
    if (!(grossG > 0)) throw new HttpError(400, `Item line ${i + 1}: enter the gross weight.`);
    if (isNaN(stoneG) || stoneG < 0 || stoneG >= grossG) throw new HttpError(400, `Item line ${i + 1}: stone weight must be less than the gross weight.`);
    if (karat != null && !(karat >= 1 && karat <= 24)) throw new HttpError(400, `Item line ${i + 1}: karat must be between 1 and 24.`);
    return { desc, qty, grossG, stoneG, netG: Math.round((grossG - stoneG) * 1000) / 1000, karat };
  });
}
function checkFeedUrl(url) {
  let u; try { u = new URL(url); } catch (e) { throw new HttpError(400, 'The rate feed URL is not valid.'); }
  if (u.protocol !== 'https:') throw new HttpError(400, 'The rate feed URL must start with https://');
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.includes(':')) throw new HttpError(400, 'The rate feed must be a public internet address.');
  return u;
}
const feedTries = new Map(); // instId -> time of the last automatic fetch attempt
async function fetchFeedRate(instId, s, by = 'auto') {
  const f = s.goldRateFeed || {};
  if (!f.url) throw new HttpError(400, 'No rate feed URL is set (Onboarding, Settings, Gold loan desk).');
  checkFeedUrl(f.url);
  const headers = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.5' };
  if (f.headerName && f.headerValue) headers[f.headerName] = f.headerValue;
  let r;
  try { r = await fetch(f.url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) }); } catch (e) { throw new HttpError(502, `The rate feed could not be reached (${e.name === 'TimeoutError' ? 'timed out' : e.message}).`); }
  if (!r.ok) throw new HttpError(502, `The rate feed answered with HTTP ${r.status}.`);
  const text = (await r.text()).slice(0, 200000);
  let value;
  if (f.path) {
    let data; try { data = JSON.parse(text); } catch (e) { throw new HttpError(502, 'The rate feed did not return JSON, so the field path cannot be read.'); }
    value = f.path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), data);
  } else {
    const m = /\d[\d,]*(\.\d+)?/.exec(text); value = m && m[0];
  }
  let rate = num(value);
  if (!(rate > 0)) throw new HttpError(502, `No number was found in the rate feed${f.path ? ` at "${f.path}"` : ''}.`);
  if (f.unit === '10g') rate /= 10;
  if (f.purity === '24') rate = rate * 916 / 999;
  rate = Math.round(rate * 100) / 100;
  if (!(rate >= 1000 && rate <= 100000)) throw new HttpError(502, `The rate feed gave ₹${rate} per gram of 22 karat, which looks wrong. Check the unit and purity settings.`);
  return saveRate(instId, istDay(), rate, 'feed', by);
}
async function saveRate(instId, date, rate22, source, by) {
  const key = `${instId}:${date}`;
  let doc = await GoldRate.findOne({ key });
  if (!doc) return GoldRate.create({ key, instId, date, rate22, source, setBy: by });
  Object.assign(doc, { rate22, source, setBy: by, setAt: new Date() });
  await doc.save();
  return doc;
}
// The reference rate for lending: the lower of the latest rate and the average of the last 30 days (RBI 2025 directions)
async function rateInfo(instId, s, allowFetch = true) {
  const today = istDay();
  if (allowFetch && s.goldRateSource === 'feed' && s.goldRateFeed && s.goldRateFeed.url && !(await GoldRate.findOne({ key: `${instId}:${today}` }))) {
    const last = feedTries.get(instId) || 0;
    if (Date.now() - last > 30 * 60 * 1000) { feedTries.set(instId, Date.now()); try { await fetchFeedRate(instId, s); } catch (e) { console.log('Gold rate feed failed:', e.message); } }
  }
  const from = istDay(new Date(Date.now() - 30 * 86400000));
  const rows = (await GoldRate.find({ instId }).sort({ date: -1 }).limit(60).lean()).filter(r => r.date <= today);
  const latest = rows[0];
  if (!latest) return { missing: true, history: [] };
  const window = rows.filter(r => r.date > from);
  const avg30 = window.length ? Math.round(window.reduce((t, r) => t + r.rate22, 0) / window.length * 100) / 100 : latest.rate22;
  return { date: latest.date, latest: latest.rate22, avg30, reference: Math.min(latest.rate22, avg30), source: latest.source, setBy: latest.setBy, stale: latest.date !== today, days: window.length, history: rows.slice(0, 30) };
}
function ltvFor(amount, s) { return amount <= s.ltvUpTo1 ? s.ltvPct1 : amount <= s.ltvUpTo2 ? s.ltvPct2 : s.ltvPct3; }
const growth = (scheme, interestPct, months) => scheme === 'bullet' ? 1 + interestPct / 100 * months / 12 : 1;
// v15: repayment schemes. EMI loans repay principal and interest in equal monthly instalments (reducing balance).
const SCHEMES = ['bullet', 'monthly_interest', 'emi'];
const parseScheme = x => SCHEMES.includes(x) ? x : 'bullet';
function schemeTenure(scheme, tenureMonths) {
  if (!Number.isInteger(tenureMonths) || tenureMonths < 1 || tenureMonths > (scheme === 'bullet' ? 12 : 36)) throw new HttpError(400, scheme === 'bullet' ? 'A bullet repayment loan can run for 1 to 12 months.' : 'Tenure must be 1 to 36 months.');
  if (scheme === 'emi' && tenureMonths < 3) throw new HttpError(400, 'An EMI loan must run for at least 3 months.');
}
const parseTiming = x => x === 'advance' ? 'advance' : 'arrears';
const parseTenureUnit = (x, months) => x === 'years' && months % 12 === 0 ? 'years' : 'months';
// EMI on the reducing balance at 1/12 of the yearly rate a month.
// arrears: paid at the end of each month (first EMI one month after disbursal): EMI = P r (1+r)^n / ((1+r)^n - 1)
// advance: paid at the start of each month (first EMI on the day of disbursal): EMI = P r (1+r)^(n-1) / ((1+r)^n - 1)
function emiAmount(P, pct, n, timing = 'arrears') {
  const r = pct / 1200;
  if (!r) return Math.ceil(P / n);
  return Math.ceil(P * r * Math.pow(1 + r, timing === 'advance' ? n - 1 : n) / (Math.pow(1 + r, n) - 1));
}
// Each row: the EMI split into interest (one month on the balance outstanding) and principal; the last EMI absorbs the rounding
function emiSchedule(P, pct, n, start, timing = 'arrears') {
  const emi = emiAmount(P, pct, n, timing), r = pct / 1200, rows = [], adv = timing === 'advance';
  let bal = P;
  for (let k = 1; k <= n; k++) {
    const interest = adv && k === 1 ? 0 : r2(bal * r);
    let principal = r2(Math.min(bal, emi - interest));
    if (k === n) principal = r2(bal);
    bal = r2(bal - principal);
    rows.push({ no: k, due: addMonths(start, adv ? k - 1 : k), emi: r2(principal + interest), interest, principal, balance: bal });
  }
  return rows;
}
const emiTotal = (P, pct, n, timing) => Math.round(emiSchedule(P, pct, n, new Date(), timing).reduce((t, x) => t + x.emi, 0));
// Largest loan within the tiered LTV; for bullet loans the LTV is on principal plus interest to maturity
function maxLoan(value, s, scheme, interestPct, months) {
  const g = growth(scheme, interestPct, months);
  const tiers = [[0, s.ltvUpTo1, s.ltvPct1], [s.ltvUpTo1, s.ltvUpTo2, s.ltvPct2], [s.ltvUpTo2, Infinity, s.ltvPct3]];
  let best = 0;
  for (const [lo, hi, pct] of tiers) { const p = Math.min(hi, value * pct / 100 / g); if (p > lo) best = Math.max(best, p); }
  return roundTo(best, 100);
}
function itemsForLoan(b, rate) {
  const src = b.itemLines && b.itemLines.length ? b.itemLines : [{ desc: 'Gold ornaments (as valued)', qty: b.itemCount || 1, grossG: b.grossWeightG, stoneG: b.stoneWeightG || 0, netG: b.netWeightG, karat: b.karat }];
  const items = src.map(x => { const k = x.karat || b.karat || 22; return { ...x, karatUsed: k, karatAssumed: !(x.karat || b.karat), value: Math.round(x.netG * rate * k / 22) }; });
  const sum = k => Math.round(items.reduce((t, x) => t + (x[k] || 0), 0) * 1000) / 1000;
  return { items, totals: { qty: sum('qty'), grossG: sum('grossG'), stoneG: sum('stoneG'), netG: sum('netG'), value: Math.round(sum('value')) } };
}
async function deskSettings(u) {
  const s = await getSettings(instOf(u));
  if (!s.loanDeskOn) throw new HttpError(400, 'The gold loan desk is not switched on for your institution (HO: Onboarding, Settings).');
  return s;
}
async function loanQuote(b, s) {
  const rate = await rateInfo(b.instId, s);
  if (rate.missing) throw new HttpError(400, 'No gold rate has been set yet. Head office must enter today\'s 22 karat rate (Gold loans tab).');
  const { items, totals } = itemsForLoan(b, rate.reference);
  const securityValue = Math.min(totals.value, b.valuationAmount || totals.value);
  return { rate: { date: rate.date, latest: rate.latest, avg30: rate.avg30, reference: rate.reference, source: rate.source, stale: rate.stale }, items, totals, securityValue, valuerValuation: b.valuationAmount };
}
const LOAN_PURPOSES = ['Agriculture', 'Business', 'Education', 'Medical', 'Housing repair', 'Personal / family', 'Other'];
const KYC_TYPES = ['Aadhaar', 'PAN', 'Voter ID', 'Passport', 'Driving licence'];
function cleanBorrower(x = {}) {
  const b = {
    name: str(x.name).slice(0, 120), relative: str(x.relative).slice(0, 120), dob: str(x.dob).slice(0, 10), gender: ['F', 'M', 'O'].includes(x.gender) ? x.gender : '',
    mobile: String(x.mobile || '').replace(/\D/g, '').slice(-10), address: str(x.address).slice(0, 300), occupation: str(x.occupation).slice(0, 80),
    kycType: KYC_TYPES.includes(x.kycType) ? x.kycType : '', kycNo: str(x.kycNo).toUpperCase().replace(/\s+/g, ''), pan: str(x.pan).toUpperCase().replace(/\s+/g, ''),
    nomineeName: str(x.nomineeName).slice(0, 120), nomineeRelation: str(x.nomineeRelation).slice(0, 40), purpose: LOAN_PURPOSES.includes(x.purpose) ? x.purpose : '',
    ownershipDeclared: x.ownershipDeclared === true || x.ownershipDeclared === 'true' || x.ownershipDeclared === 'on'
  };
  if (!b.name) throw new HttpError(400, 'Enter the borrower\'s name.');
  if (!/^[6-9]\d{9}$/.test(b.mobile)) throw new HttpError(400, 'Enter a valid 10-digit mobile number for the OTP.');
  if (!b.address) throw new HttpError(400, 'Enter the borrower\'s address.');
  if (!b.kycType) throw new HttpError(400, 'Choose the KYC document.');
  if (b.kycType === 'Aadhaar') {
    const d = b.kycNo.replace(/\D/g, '');
    if (d.length === 12) b.kycNo = 'XXXX-XXXX-' + d.slice(-4); // only the last 4 digits are kept
    else if (!/^X{4}-X{4}-\d{4}$/.test(b.kycNo)) throw new HttpError(400, 'Enter the 12-digit Aadhaar number (only the last 4 digits are stored).');
  } else if (!/^[A-Z0-9\/-]{5,20}$/.test(b.kycNo)) throw new HttpError(400, `Enter the ${b.kycType} number.`);
  if (b.kycType === 'PAN' && !/^[A-Z]{5}\d{4}[A-Z]$/.test(b.kycNo)) throw new HttpError(400, 'The PAN is not in the right format (e.g. ABCDE1234F).');
  if (b.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(b.pan)) throw new HttpError(400, 'The PAN is not in the right format (e.g. ABCDE1234F).');
  if (b.dob && isNaN(new Date(b.dob))) throw new HttpError(400, 'Date of birth is not a valid date.');
  if (!b.purpose) throw new HttpError(400, 'Choose the purpose of the loan.');
  if (!b.ownershipDeclared) throw new HttpError(400, 'The borrower must declare that the ornaments are their own.');
  return b;
}
async function checkLoanNo(loanNo, instId, exceptLoanId) {
  if (!/^[A-Za-z0-9\/-]{3,30}$/.test(loanNo)) throw new HttpError(400, 'Loan number: 3 to 30 letters, digits, "/" or "-".');
  const clash = await GoldLoan.findOne({ instId, loanNo, status: { $ne: 'cancelled' }, loanId: { $ne: exceptLoanId || '' } });
  if (clash) throw new HttpError(400, `Loan number ${loanNo} is already used (${clash.loanId}).`);
  if (await Booking.findOne({ instId, lan: loanNo, status: 'closed_disbursed', loanId: { $ne: exceptLoanId || '' } })) throw new HttpError(400, `Loan number ${loanNo} is already used on a disbursed case.`);
}
async function nextLoanNo(s, instId) {
  const prefix = (s.loanNoPrefix || 'GL') + istDay().slice(2, 4);
  const docs = await GoldLoan.find({ instId, loanNo: new RegExp('^' + prefix + '\\d{5}$') }).select('loanNo').lean();
  const max = docs.reduce((m, d) => Math.max(m, parseInt(d.loanNo.slice(prefix.length), 10) || 0), 0);
  return prefix + String(max + 1).padStart(5, '0');
}
// Fill a loan from the request: borrower, terms, eligibility. Throws when something is wrong.
async function buildLoan(loan, b, s, body) {
  const q = await loanQuote(b, s);
  const scheme = parseScheme(body.scheme);
  const interestPct = body.interestPct === '' || body.interestPct == null ? s.glInterestPct : num(body.interestPct);
  const tenureMonths = body.tenureMonths === '' || body.tenureMonths == null ? s.glTenureMonths : num(body.tenureMonths);
  if (!(interestPct >= 0 && interestPct <= 36)) throw new HttpError(400, 'Interest must be between 0 and 36% a year.');
  schemeTenure(scheme, tenureMonths);
  const emiTiming = scheme === 'emi' ? parseTiming(body.emiTiming) : undefined, tenureUnit = parseTenureUnit(body.tenureUnit, tenureMonths);
  const eligible = maxLoan(q.securityValue, s, scheme, interestPct, tenureMonths);
  const amount = num(body.amount);
  if (!(amount >= 1000)) throw new HttpError(400, 'Enter a loan amount of at least ₹1,000.');
  if (amount > eligible) throw new HttpError(400, `The loan can be at most ${inr(eligible)} on this gold at these terms.`);
  const disbursalMode = ['cash', 'account', 'neft'].includes(body.disbursalMode) ? body.disbursalMode : 'account';
  if (disbursalMode === 'cash' && amount > 20000) throw new HttpError(400, 'Cash disbursal is limited to ₹20,000. Choose credit to account or NEFT.');
  const packetNo = str(body.packetNo).slice(0, 30);
  if (!packetNo) throw new HttpError(400, 'Enter the packet / seal number of the sealed gold packet.');
  const borrower = cleanBorrower(body.borrower || {});
  if (amount > 250000 && !borrower.pan && borrower.kycType !== 'PAN') throw new HttpError(400, 'Enter the borrower\'s PAN for a loan above ₹2.5 lakh.');
  let loanNo = str(body.loanNo).toUpperCase();
  if (s.loanNoMode === 'auto') loanNo = loan.loanNo && loan.status === 'sanctioned' ? loan.loanNo : '';
  if (s.loanNoMode === 'manual' && !loanNo) throw new HttpError(400, 'Enter the loan number from your register.');
  if (loanNo) await checkLoanNo(loanNo, b.instId, loan.loanId);
  const g = growth(scheme, interestPct, tenureMonths);
  Object.assign(loan, {
    borrower, items: q.items, totals: q.totals, rate: q.rate, securityValue: q.securityValue, valuerValuation: q.valuerValuation,
    scheme, amount, interestPct, tenureMonths, penalPct: s.glPenalPct, processingFee: Math.round(amount * s.glProcessingFeePct / 100), ltvPct: ltvFor(amount, s),
    ltvActualPct: Math.round(amount * g / q.securityValue * 10000) / 100, eligible, maturityAmount: scheme === 'emi' ? emiTotal(amount, interestPct, tenureMonths, emiTiming) : Math.round(amount * g), disbursalMode, packetNo, noticeDays: s.glNoticeDays,
    loanNo: loanNo || undefined, emi: scheme === 'emi' ? emiAmount(amount, interestPct, tenureMonths, emiTiming) : undefined, emiTiming, tenureUnit,
    emiSchedule: scheme === 'emi' ? emiSchedule(amount, interestPct, tenureMonths, new Date(), emiTiming) : undefined // preview; dated again on sanction
  });
  return loan;
}
function newOtp(loan) {
  const otp = String(crypto.randomInt(100000, 1000000));
  loan.otpHash = crypto.createHash('sha256').update(`${TOKEN_SECRET}:${loan.loanId}:${otp}`).digest('hex');
  loan.otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000); loan.otpAttempts = 0;
  return otp;
}
const otpOut = (loan, otp) => ({ ...loan, demoOtp: otp, otpNote: 'SMS is not connected yet, so the OTP is shown here for the demo.' });
const loanOut = l => { const o = l.toObject ? l.toObject() : { ...l }; delete o.otpHash; delete o._id; delete o.__v; return o; };
async function loanFilter(u) {
  if (u.role === 'glo') return { branchCode: u.branchCode };
  if (u.role === 'region') return { branchCode: { $in: await regionBranchCodes(u) } };
  return inInst(u);
}
async function loadLoan(req) {
  const l = await GoldLoan.findOne({ loanId: req.params.id, ...(await loanFilter(req.user)) });
  if (!l) throw new HttpError(404, 'Gold loan not found.');
  return l;
}

app.get('/api/goldrate', auth(), wrap(async (req, res) => {
  const s = await getSettings(instOf(req.user));
  res.json({ ...(await rateInfo(instOf(req.user), s, true)), source: s.goldRateSource, today: istDay() });
}));
app.put('/api/goldrate', auth('ho'), wrap(async (req, res) => {
  const rate = num(req.body.rate22), date = str(req.body.date) || istDay();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > istDay()) throw new HttpError(400, 'Choose today or an earlier date.');
  if (!(rate >= 1000 && rate <= 100000)) throw new HttpError(400, 'Enter the 22 karat rate in rupees per gram (e.g. 14700).');
  await saveRate(instOf(req.user), date, Math.round(rate * 100) / 100, 'manual', req.user.id);
  res.json(await rateInfo(instOf(req.user), await getSettings(instOf(req.user)), false));
}));
app.post('/api/goldrate/fetch', auth('ho'), wrap(async (req, res) => {
  const s = await getSettings(instOf(req.user));
  const doc = await fetchFeedRate(instOf(req.user), s, req.user.id);
  res.json({ fetched: doc.rate22, ...(await rateInfo(instOf(req.user), s, false)) });
}));
app.get('/api/loans', auth('glo', 'ho', 'region'), wrap(async (req, res) => {
  res.json((await GoldLoan.find(await loanFilter(req.user)).sort({ createdAt: -1 }).limit(2000).lean()).map(loanView));
}));
app.get('/api/loans/quote/:bookingId', auth('glo'), wrap(async (req, res) => {
  const s = await deskSettings(req.user);
  const b = await Booking.findOne({ bookingId: req.params.bookingId, branchCode: req.user.branchCode });
  if (!b) throw new HttpError(404, 'Booking not found.');
  if (b.status !== 'valued') throw new HttpError(400, 'A loan can be made only on a valued case that is not yet closed.');
  const q = await loanQuote(b, s);
  const terms = { interestPct: s.glInterestPct, tenureMonths: s.glTenureMonths, penalPct: s.glPenalPct, processingFeePct: s.glProcessingFeePct, noticeDays: s.glNoticeDays,
    ltv: [[s.ltvUpTo1, s.ltvPct1], [s.ltvUpTo2, s.ltvPct2], [null, s.ltvPct3]], loanNoMode: s.loanNoMode, loanNoPrefix: s.loanNoPrefix };
  res.json({ ...q, terms, eligible: maxLoan(q.securityValue, s, 'bullet', s.glInterestPct, s.glTenureMonths), purposes: LOAN_PURPOSES, kycTypes: KYC_TYPES,
    booking: { bookingId: b.bookingId, refId: b.refId, lan: b.lan, customerName: b.customerName, valuerSysId: b.valuerSysId, valuedAt: b.valuedAt, loanId: b.loanId } });
}));
app.get('/api/loans/:id', auth('glo', 'ho', 'region'), wrap(async (req, res) => res.json(loanView(await loadLoan(req)))));
// GLO creates a draft loan from a valued case; the borrower gets an OTP to accept the terms
app.post('/api/loans', auth('glo'), wrap(async (req, res) => {
  const s = await deskSettings(req.user);
  const b = await Booking.findOne({ bookingId: req.body.bookingId, branchCode: req.user.branchCode });
  if (!b) throw new HttpError(404, 'Booking not found.');
  if (b.status !== 'valued') throw new HttpError(400, 'A loan can be made only on a valued case that is not yet closed.');
  if (b.loanId && (await GoldLoan.findOne({ loanId: b.loanId, status: { $ne: 'cancelled' } }))) throw new HttpError(400, `This case already has a gold loan (${b.loanId}).`);
  const [branch, glo, valuer, inst] = await Promise.all([Branch.findOne({ branchCode: b.branchCode }), GloUser.findOne({ employeeId: req.user.id }), Valuer.findOne({ sysId: b.valuerSysId }), institutionOf(b.instId)]);
  const agency = b.agencyId ? await Agency.findOne({ agencyId: b.agencyId }) : null;
  let loan = {
    loanId: await nextId(GoldLoan, 'loanId', 'GLN', 5), instId: b.instId, bankName: inst ? inst.name : (branch && branch.bankName), branchCode: b.branchCode,
    branchName: branch ? branch.branchName : b.branchCode, branchAddress: branch ? (branch.address || [branch.locality, branch.city].filter(Boolean).join(', ')) : '', gloId: req.user.id, gloName: glo ? glo.fullName : req.user.name,
    bookingId: b.bookingId, refId: b.refId, valuerSysId: b.valuerSysId, valuerName: valuer ? valuer.name : b.valuerSysId, agencyName: agency ? agency.agencyName : 'Independent valuer', valuedAt: b.valuedAt, status: 'draft'
  };
  await buildLoan(loan, b, s, req.body);
  const otp = newOtp(loan);
  loan = await GoldLoan.create(loan);
  b.loanId = loan.loanId; if (!b.customerName) b.customerName = loan.borrower.name; await b.save();
  res.status(201).json(otpOut(loanOut(loan), otp));
}));
app.put('/api/loans/:id', auth('glo'), wrap(async (req, res) => {
  const s = await deskSettings(req.user);
  const loan = await loadLoan(req);
  if (loan.status !== 'draft') throw new HttpError(400, 'Only a draft loan can be changed.');
  const b = await Booking.findOne({ bookingId: loan.bookingId });
  await buildLoan(loan, b, s, req.body);
  const otp = newOtp(loan); loan.otpVerifiedAt = undefined;
  await loan.save();
  res.json(otpOut(loanOut(loan), otp));
}));
app.post('/api/loans/:id/otp', auth('glo'), wrap(async (req, res) => {
  const loan = await loadLoan(req);
  if (loan.status !== 'draft') throw new HttpError(400, 'This loan is no longer a draft.');
  const otp = newOtp(loan); await loan.save();
  res.json(otpOut(loanOut(loan), otp));
}));
// Borrower's OTP accepted: the loan is sanctioned, the loan number assigned, and the valuation case closed as disbursed
app.post('/api/loans/:id/sanction', auth('glo'), wrap(async (req, res) => {
  const s = await deskSettings(req.user);
  const loan = await loadLoan(req);
  if (loan.status !== 'draft') throw new HttpError(400, 'This loan is no longer a draft.');
  if (!loan.otpHash || !loan.otpExpiresAt || new Date(loan.otpExpiresAt) < new Date()) throw new HttpError(400, 'The OTP has expired. Send a new one.');
  if (loan.otpAttempts >= 5) throw new HttpError(400, 'Too many wrong OTPs. Send a new one.');
  const otp = String(req.body.otp || '').replace(/\D/g, '');
  const hash = crypto.createHash('sha256').update(`${TOKEN_SECRET}:${loan.loanId}:${otp}`).digest('hex');
  if (hash !== loan.otpHash) { loan.otpAttempts += 1; await loan.save(); throw new HttpError(400, `Wrong OTP. ${5 - loan.otpAttempts} tries left.`); }
  const b = await Booking.findOne({ bookingId: loan.bookingId });
  if (!b || b.status !== 'valued') throw new HttpError(400, 'The valuation case is no longer open, so this loan cannot be sanctioned.');
  if (!loan.loanNo) { if (s.loanNoMode === 'manual') throw new HttpError(400, 'Enter the loan number first (Edit).'); loan.loanNo = await nextLoanNo(s, loan.instId); }
  await checkLoanNo(loan.loanNo, loan.instId, loan.loanId);
  const now = new Date();
  Object.assign(loan, { status: 'sanctioned', otpVerifiedAt: now, sanctionedAt: now, dueDate: addMonths(now, loan.tenureMonths), otpHash: undefined });
  startServicing(loan, now);
  await loan.save();
  await closeBooking(b, req.user, { outcome: 'disbursed', lan: loan.loanNo, loanAmount: loan.amount, customerName: loan.borrower.name });
  await notify([hoKey(req.user)], 'closed', 'Gold loan sanctioned', `${req.user.name} sanctioned gold loan ${loan.loanNo} for ${inr(loan.amount)} at ${loan.branchName} (packet ${loan.packetNo}).`, b.bookingId);
  res.json(loanView(loan));
}));
app.post('/api/loans/:id/cancel', auth('glo'), wrap(async (req, res) => {
  const loan = await loadLoan(req);
  if (loan.status !== 'draft') throw new HttpError(400, 'Only a draft loan can be cancelled.');
  Object.assign(loan, { status: 'cancelled', cancelledAt: new Date(), cancelReason: str(req.body.reason).slice(0, 200) || undefined, otpHash: undefined });
  await loan.save();
  await Booking.updateOne({ bookingId: loan.bookingId, loanId: loan.loanId }, { $unset: { loanId: 1 } });
  res.json(loanOut(loan));
}));
// ---------- Loan servicing (v13): interest, payments, renewal and top-up, closure, gold release, overdue and notices ----------
const r2 = n => Math.round(n * 100) / 100;
const dayNo = d => Math.floor(Date.parse(istDay(new Date(d))) / 86400000); // India calendar day number
const daysBetween = (a, b) => Math.max(0, dayNo(b) - dayNo(a));
// Bank working days: no Sundays and no 2nd or 4th Saturdays (public holidays are not known here)
function workingDaysBetween(a, b) {
  let n = 0;
  for (let d = dayNo(a) + 1; d <= dayNo(b); d++) {
    const x = new Date(d * 86400000), wd = x.getUTCDay(), nth = Math.ceil(x.getUTCDate() / 7);
    if (wd === 0 || (wd === 6 && (nth === 2 || nth === 4))) continue;
    n++;
  }
  return n;
}
const RELEASE_DAYS = 7, RELEASE_COMP_PER_DAY = 5000;
// Where a loan stands on a given day: interest and penal interest accrue daily (simple) on the principal outstanding
function loanState(l, asOf = new Date()) {
  if (l.status !== 'sanctioned') {
    const s = { principal: 0, interest: 0, penal: 0, payable: 0, dpd: 0, bucket: l.status, status: l.status };
    if (l.status === 'closed') { const wd = workingDaysBetween(l.closedAt, asOf); s.releasePendingDays = wd; s.releaseLate = wd > RELEASE_DAYS; s.compensationSoFar = Math.max(0, wd - RELEASE_DAYS) * RELEASE_COMP_PER_DAY; }
    return s;
  }
  if (l.scheme === 'emi' && l.emiSchedule) return emiLoanState(l, asOf);
  const principal = l.principalOut ?? l.amount;
  const from = l.accruedTo || l.sanctionedAt;
  const interest = r2((l.interestBal || 0) + principal * l.interestPct / 100 / 365 * daysBetween(from, asOf));
  let penal = l.penalBal || 0;
  const em = l.scheme === 'emi' && l.emiSchedule ? emiPosition(l, asOf) : null;
  if (em) { // EMI loans: penal runs on the unpaid instalments from the date the oldest one fell due
    if (em.arrears > 0 && em.oldestUnpaid) penal += em.arrears * (l.penalPct || 0) / 100 / 365 * daysBetween(new Date(Math.max(new Date(from), new Date(em.oldestUnpaid.due))), asOf);
  } else if (dayNo(asOf) > dayNo(l.dueDate)) penal += principal * (l.penalPct || 0) / 100 / 365 * daysBetween(new Date(Math.max(new Date(from), new Date(l.dueDate))), asOf);
  penal = r2(penal);
  const payable = Math.ceil(principal + interest + penal);
  const pastDue = dayNo(asOf) - dayNo(l.dueDate);
  // monthly-interest loans also fall due when interest is unpaid for more than a month; EMI loans when an instalment is unpaid
  const interestLate = l.scheme === 'monthly_interest' ? daysBetween(l.interestPaidThrough || l.sanctionedAt, asOf) - 30 : 0;
  const emiLate = em && em.arrears > 0 && em.oldestUnpaid ? daysBetween(em.oldestUnpaid.due, asOf) : 0;
  const dpd = Math.max(0, pastDue, interestLate, emiLate);
  const bucket = dpd === 0 ? 'regular' : dpd <= 30 ? 'sma0' : dpd <= 60 ? 'sma1' : dpd <= 90 ? 'sma2' : 'npa';
  const auction = (l.notices || []).filter(n => n.kind === 'auction').slice(-1)[0];
  const auctionDue = !!(auction && dpd > 0 && new Date(auction.auctionAfter) <= asOf);
  const out = { principal: r2(principal), interest, penal, payable, dpd, bucket, daysToDue: Math.max(0, -pastDue), status: dpd > 0 ? 'overdue' : 'active', auctionDue };
  if (em) {
    const next = em.next ? { no: em.next.no, due: em.next.due, amount: Math.min(payable, Math.ceil(em.next.emi - em.nextPaid)) } : null;
    Object.assign(out, { emi: l.emi, emisTotal: l.emiSchedule.length, emisDue: em.dueCount, emisPaid: em.paidCount, emiArrears: r2(em.arrears), emiDueNow: em.arrears > 0 ? Math.min(payable, Math.ceil(em.arrears + penal)) : 0, nextEmi: next, emiPaidTotal: r2(em.paid) });
  }
  return out;
}
// v16 EMI loans: interest is charged a month at a time with each EMI (1/12 of the yearly rate on the balance for that month),
// not daily. A part-prepayment lowers the interest in later EMIs; a late EMI does not raise it (penal interest covers lateness).
// Closing between EMIs adds interest for the days since the last EMI date.
function emiLoanState(l, asOf) {
  const rows = l.emiSchedule, r = l.interestPct / 1200, adv = l.emiTiming === 'advance';
  const start = new Date(l.emiStart || l.sanctionedAt);
  const pays = (l.txns || []).filter(t => (t.type === 'payment' || t.type === 'closure') && new Date(t.at) >= start);
  const principalPaidBy = d => pays.filter(t => dayNo(t.at) <= dayNo(d)).reduce((a, t) => a + (t.principal || 0), 0);
  const principal = l.principalOut ?? l.amount;
  let interestDue = 0, lastDate = start;
  rows.forEach((row, i) => {
    if (dayNo(row.due) > dayNo(asOf)) return;
    lastDate = row.due;
    if (adv && i === 0) return; // the first advance EMI is all principal
    const prev = i === 0 ? start : rows[i - 1].due, schedOpen = i === 0 ? l.amount : rows[i - 1].balance;
    interestDue += r2(r * Math.min(schedOpen, Math.max(0, l.amount - principalPaidBy(prev))));
  });
  const interestPaid = pays.reduce((a, t) => a + (t.interest || 0), 0);
  const interestOut = Math.max(0, r2(interestDue - interestPaid));
  // only if the loan is closed today; none once every EMI has fallen due (lateness is covered by penal interest)
  const broken = dayNo(asOf) >= dayNo(rows[rows.length - 1].due) ? 0 : r2(principal * l.interestPct / 100 / 365 * daysBetween(lastDate, asOf));
  const em = emiPosition(l, asOf);
  let penal = l.penalBal || 0;
  const from = l.accruedTo || l.sanctionedAt;
  if (em.arrears > 0 && em.oldestUnpaid) penal += em.arrears * (l.penalPct || 0) / 100 / 365 * daysBetween(new Date(Math.max(new Date(from), new Date(em.oldestUnpaid.due))), asOf);
  penal = r2(penal);
  const payable = Math.ceil(r2(principal + interestOut + broken + penal));
  const pastDue = dayNo(asOf) - dayNo(l.dueDate);
  const emiLate = em.arrears > 0 && em.oldestUnpaid ? daysBetween(em.oldestUnpaid.due, asOf) : 0;
  const dpd = Math.max(0, pastDue, emiLate);
  const bucket = dpd === 0 ? 'regular' : dpd <= 30 ? 'sma0' : dpd <= 60 ? 'sma1' : dpd <= 90 ? 'sma2' : 'npa';
  const auction = (l.notices || []).filter(n => n.kind === 'auction').slice(-1)[0];
  const next = em.next ? { no: em.next.no, due: em.next.due, amount: Math.min(payable, Math.ceil(em.next.emi - em.nextPaid)) } : null;
  return { principal: r2(principal), interest: r2(interestOut + broken), emiInterestDue: interestOut, brokenInterest: broken, penal, payable, dpd, bucket, daysToDue: Math.max(0, -pastDue), status: dpd > 0 ? 'overdue' : 'active',
    auctionDue: !!(auction && dpd > 0 && new Date(auction.auctionAfter) <= asOf),
    emi: l.emi, emiTiming: l.emiTiming || 'arrears', emisTotal: rows.length, emisDue: em.dueCount, emisPaid: em.paidCount, emiArrears: r2(em.arrears), emiDueNow: em.arrears > 0 ? Math.min(payable, Math.ceil(em.arrears + penal)) : 0, nextEmi: next, emiPaidTotal: r2(em.paid) };
}
// Where an EMI loan stands against its schedule: payments towards interest and principal since the schedule began cover instalments in order
function emiPosition(l, asOf) {
  const start = new Date(l.emiStart || l.sanctionedAt);
  const paid = r2((l.txns || []).filter(t => (t.type === 'payment' || t.type === 'closure') && new Date(t.at) >= start).reduce((a, t) => a + (t.interest || 0) + (t.principal || 0), 0));
  let cum = 0, paidCount = 0, dueCount = 0, dueSum = 0, oldestUnpaid = null, next = null, nextPaid = 0;
  for (const row of l.emiSchedule) {
    const before = cum; cum = r2(cum + row.emi);
    const covered = paid + 0.5 >= cum;
    if (covered) paidCount++;
    else if (!next) { next = row; nextPaid = Math.max(0, r2(paid - before)); }
    if (dayNo(row.due) <= dayNo(asOf)) { dueCount++; dueSum = cum; if (!covered && !oldestUnpaid) oldestUnpaid = row; }
  }
  return { paid, paidCount, dueCount, arrears: Math.max(0, r2(dueSum - paid)), oldestUnpaid, next, nextPaid };
}
const loanView = l => { const o = loanOut(l); o.state = loanState(o); delete o.pendingOtpHash; return o; };
// Fold accrued interest and penal into the balances, as of now
function crystallize(l, now) {
  const s = loanState(l, now);
  Object.assign(l, { principalOut: s.principal, interestBal: s.interest, penalBal: s.penal, accruedTo: now });
  return s;
}
function startServicing(l, now) {
  if (l.scheme === 'emi') setEmiSchedule(l, l.amount, now);
  Object.assign(l, { principalOut: l.amount, interestBal: 0, penalBal: 0, accruedTo: now, interestPaidThrough: now, txns: [{ txnId: 'T1', type: 'disbursal', at: now, amount: l.amount, principal: l.amount, interest: 0, penal: 0, mode: l.disbursalMode, by: l.gloId, balanceAfter: l.amount }], notices: [], renewalCount: 0 });
  // EMI in advance: the first EMI is taken out of the disbursal
  if (l.scheme === 'emi' && l.emiTiming === 'advance') {
    const first = l.emiSchedule[0];
    l.txns[0].netPaid = r2(l.amount - first.emi);
    collectFirstEmi(l, now, 'deducted', 'From the disbursal', l.gloId);
  }
}
function setEmiSchedule(l, P, now) {
  const timing = parseTiming(l.emiTiming);
  const rows = emiSchedule(P, l.interestPct, l.tenureMonths, now, timing);
  Object.assign(l, { emiTiming: timing, emi: emiAmount(P, l.interestPct, l.tenureMonths, timing), emiStart: now, emiSchedule: rows, dueDate: rows[rows.length - 1].due });
}
function collectFirstEmi(l, now, mode, ref, by) {
  const first = l.emiSchedule[0];
  l.principalOut = r2(l.principalOut - first.principal);
  l.txns = [...(l.txns || []), { txnId: nextTxnId(l), receiptNo: receiptNo(l), type: 'payment', at: now, amount: first.emi, penal: 0, interest: 0, principal: first.principal, roundOff: 0, mode, ref, by, balanceAfter: l.principalOut, emiNo: 1 }];
}
const PAY_MODES = { cash: 'Cash', account: 'Debit to savings account', upi: 'UPI', neft: 'NEFT / RTGS', cheque: 'Cheque' }; // 'deducted' (first advance EMI) is set by the system only
function cleanPayMode(body, amount) {
  const mode = PAY_MODES[body.mode] ? body.mode : 'cash';
  if (mode === 'cash' && amount >= 200000) throw new HttpError(400, 'Cash payments must be below ₹2,00,000 (Income Tax Act). Use another mode.');
  const ref = str(body.ref).slice(0, 40);
  if (mode !== 'cash' && !ref) throw new HttpError(400, 'Enter the transaction / UTR / cheque reference.');
  return { mode, ref };
}
async function loadServicedLoan(req, { glo = true } = {}) {
  const l = await loadLoan(req);
  if (glo && req.user.role !== 'glo') throw new HttpError(403, 'Only the branch GLO can do this.');
  if (l.principalOut == null && l.status === 'sanctioned') startServicing(l, l.sanctionedAt || new Date()); // loans made before v13
  return l;
}
const nextTxnId = l => 'T' + ((l.txns || []).length + 1);
const receiptNo = l => `${l.loanNo}/R${String((l.txns || []).filter(t => t.type !== 'disbursal').length + 1).padStart(3, '0')}`;
const servicedSave = async l => { ['txns', 'notices', 'history', 'release', 'pending', 'emiSchedule'].forEach(k => l.markModified && l.markModified(k)); await l.save(); };

app.get('/api/loans/:id/state', auth('glo', 'ho', 'region'), wrap(async (req, res) => res.json(loanView(await loadServicedLoan(req, { glo: false })))));

// Payment at the branch: penal interest first, then interest, then principal. Paying everything closes the loan.
app.post('/api/loans/:id/payments', auth('glo'), wrap(async (req, res) => {
  const l = await loadServicedLoan(req);
  if (l.status !== 'sanctioned') throw new HttpError(400, 'Payments can be taken only on an active loan.');
  const now = new Date();
  const s = crystallize(l, now);
  const amount = r2(num(req.body.amount));
  if (!(amount >= 1)) throw new HttpError(400, 'Enter the amount received.');
  if (amount > s.payable) throw new HttpError(400, `That is more than the full amount to close the loan today (${inr(s.payable)}).`);
  const { mode, ref } = cleanPayMode(req.body, amount);
  if (l.scheme === 'emi' && l.emiSchedule && amount < s.payable) l.interestBal = s.emiInterestDue; // the days since the last EMI are charged only on closure
  let left = amount;
  const penal = r2(Math.min(left, l.penalBal)); left = r2(left - penal);
  const interest = r2(Math.min(left, l.interestBal)); left = r2(left - interest);
  const principal = r2(Math.min(left, l.principalOut)); left = r2(left - principal);
  l.penalBal = r2(l.penalBal - penal); l.interestBal = r2(l.interestBal - interest); l.principalOut = r2(l.principalOut - principal);
  if (l.interestBal <= 0.009) { l.interestBal = 0; l.interestPaidThrough = now; }
  const closes = l.principalOut <= 0.009 && l.interestBal <= 0.009 && l.penalBal <= 0.009;
  const roundOff = closes ? r2(left) : 0; // paying the rounded-up closing amount leaves a few paise
  const txn = { txnId: nextTxnId(l), receiptNo: receiptNo(l), type: closes ? 'closure' : 'payment', at: now, amount, penal, interest, principal, roundOff, mode, ref, by: req.user.id, balanceAfter: closes ? 0 : l.principalOut };
  l.txns = [...(l.txns || []), txn];
  if (closes) Object.assign(l, { status: 'closed', closedAt: now, principalOut: 0, interestBal: 0, penalBal: 0 });
  await servicedSave(l);
  if (closes) await notify([hoKey(req.user)], 'closed', 'Gold loan repaid', `${l.loanNo} (${l.borrower.name}) at ${l.branchName} is fully repaid. The gold (packet ${l.packetNo}) must be returned within ${RELEASE_DAYS} working days.`, l.bookingId);
  res.status(201).json({ loan: loanView(l), txn });
}));

// Renewal or top-up: dues are cleared, the gold is revalued at today's rate, and new terms start today. Needs the borrower's OTP.
async function renewalQuote(l, s) {
  const rate = await rateInfo(l.instId, s);
  if (rate.missing) throw new HttpError(400, 'No gold rate has been set.');
  const { items, totals } = itemsForLoan({ itemLines: l.items, karat: null }, rate.reference);
  const st = loanState(l);
  return { rate: { date: rate.date, latest: rate.latest, avg30: rate.avg30, reference: rate.reference, source: rate.source, stale: rate.stale }, items, totals, securityValue: totals.value, state: st,
    terms: { interestPct: s.glInterestPct, tenureMonths: s.glTenureMonths, processingFeePct: s.glProcessingFeePct, ltv: [[s.ltvUpTo1, s.ltvPct1], [s.ltvUpTo2, s.ltvPct2], [null, s.ltvPct3]] } };
}
app.get('/api/loans/:id/renewal-quote', auth('glo'), wrap(async (req, res) => {
  const s = await deskSettings(req.user);
  const l = await loadServicedLoan(req);
  if (l.status !== 'sanctioned') throw new HttpError(400, 'Only an active loan can be renewed.');
  const q = await renewalQuote(l, s);
  res.json({ ...q, eligible: maxLoan(q.securityValue, s, 'bullet', s.glInterestPct, s.glTenureMonths) });
}));
app.post('/api/loans/:id/renewal', auth('glo'), wrap(async (req, res) => {
  const s = await deskSettings(req.user);
  const l = await loadServicedLoan(req);
  if (l.status !== 'sanctioned') throw new HttpError(400, 'Only an active loan can be renewed.');
  const q = await renewalQuote(l, s);
  const scheme = parseScheme(req.body.scheme);
  const interestPct = req.body.interestPct === '' || req.body.interestPct == null ? s.glInterestPct : num(req.body.interestPct);
  const tenureMonths = req.body.tenureMonths === '' || req.body.tenureMonths == null ? s.glTenureMonths : num(req.body.tenureMonths);
  if (!(interestPct >= 0 && interestPct <= 36)) throw new HttpError(400, 'Interest must be between 0 and 36% a year.');
  schemeTenure(scheme, tenureMonths);
  const emiTiming = scheme === 'emi' ? parseTiming(req.body.emiTiming) : undefined, tenureUnit = parseTenureUnit(req.body.tenureUnit, tenureMonths);
  const eligible = maxLoan(q.securityValue, s, scheme, interestPct, tenureMonths);
  const amount = num(req.body.amount);
  if (!(amount >= 1000)) throw new HttpError(400, 'The renewed loan must be at least ₹1,000. To close the loan, take a full payment instead.');
  if (amount > eligible) throw new HttpError(400, `At today's gold rate the loan can be at most ${inr(eligible)} at these terms.`);
  const dues = r2(q.state.interest + q.state.penal), principalNow = q.state.principal;
  const topUp = r2(Math.max(0, amount - principalNow)), paydown = r2(Math.max(0, principalNow - amount));
  const fee = Math.round(topUp * s.glProcessingFeePct / 100);
  const firstEmi = scheme === 'emi' && emiTiming === 'advance' ? emiSchedule(amount, interestPct, tenureMonths, new Date(), 'advance')[0].emi : 0; // EMI in advance: the first EMI is due on renewal
  const net = r2(dues + paydown + fee - topUp + firstEmi); // > 0: borrower pays; < 0: paid out to the borrower
  const pay = net > 0 ? cleanPayMode(req.body, net) : { mode: ['cash', 'account', 'neft'].includes(req.body.mode) ? req.body.mode : 'account', ref: str(req.body.ref).slice(0, 40) };
  if (net < 0 && pay.mode === 'cash' && -net > 20000) throw new HttpError(400, 'Cash payout is limited to ₹20,000. Choose credit to account or NEFT.');
  if (amount > 250000 && !l.borrower.pan && l.borrower.kycType !== 'PAN') throw new HttpError(400, 'The borrower\'s PAN is needed for a loan above ₹2.5 lakh. Record it on a new loan.');
  const g = growth(scheme, interestPct, tenureMonths);
  l.pending = { type: 'renewal', at: new Date(), amount, scheme, interestPct, tenureMonths, eligible, dues, principalBefore: principalNow, topUp, paydown, processingFee: fee, net, mode: pay.mode, ref: pay.ref,
    securityValue: q.securityValue, rate: q.rate, items: q.items, totals: q.totals, ltvPct: ltvFor(amount, s), ltvActualPct: Math.round(amount * g / q.securityValue * 10000) / 100, maturityAmount: scheme === 'emi' ? emiTotal(amount, interestPct, tenureMonths, emiTiming) : Math.round(amount * g), emi: scheme === 'emi' ? emiAmount(amount, interestPct, tenureMonths, emiTiming) : undefined, emiTiming, tenureUnit, firstEmi };
  const otp = setPendingOtp(l);
  await servicedSave(l);
  res.json({ loan: loanView(l), demoOtp: otp, otpNote: 'SMS is not connected yet, so the OTP is shown here for the demo.' });
}));
function setPendingOtp(l) {
  const otp = String(crypto.randomInt(100000, 1000000));
  Object.assign(l, { pendingOtpHash: crypto.createHash('sha256').update(`${TOKEN_SECRET}:${l.loanId}:p:${otp}`).digest('hex'), pendingOtpExp: new Date(Date.now() + 10 * 60 * 1000), pendingAttempts: 0 });
  return otp;
}
// Gold release after closure: the GLO checks the seal and the borrower acknowledges by OTP
app.post('/api/loans/:id/release', auth('glo'), wrap(async (req, res) => {
  const l = await loadServicedLoan(req);
  if (l.status !== 'closed') throw new HttpError(400, 'Gold can be released only after the loan is fully repaid.');
  if (!(req.body.sealIntact === true || req.body.sealIntact === 'true')) throw new HttpError(400, 'Release only if the packet seal is intact and the items match the pledge receipt. Otherwise stop and report it to the branch manager.');
  l.pending = { type: 'release', at: new Date(), remarks: str(req.body.remarks).slice(0, 200), collectedBy: str(req.body.collectedBy).slice(0, 120) || l.borrower.name };
  const otp = setPendingOtp(l);
  await servicedSave(l);
  res.json({ loan: loanView(l), demoOtp: otp, otpNote: 'SMS is not connected yet, so the OTP is shown here for the demo.' });
}));
app.post('/api/loans/:id/pending/otp', auth('glo'), wrap(async (req, res) => {
  const l = await loadServicedLoan(req);
  if (!l.pending) throw new HttpError(400, 'Nothing is waiting for the borrower\'s OTP.');
  const otp = setPendingOtp(l); await servicedSave(l);
  res.json({ loan: loanView(l), demoOtp: otp, otpNote: 'SMS is not connected yet, so the OTP is shown here for the demo.' });
}));
app.delete('/api/loans/:id/pending', auth('glo'), wrap(async (req, res) => {
  const l = await loadServicedLoan(req);
  Object.assign(l, { pending: undefined, pendingOtpHash: undefined }); await servicedSave(l);
  res.json(loanView(l));
}));
app.post('/api/loans/:id/pending/confirm', auth('glo'), wrap(async (req, res) => {
  const l = await loadServicedLoan(req);
  const p = l.pending;
  if (!p) throw new HttpError(400, 'Nothing is waiting for the borrower\'s OTP.');
  if (!l.pendingOtpHash || new Date(l.pendingOtpExp) < new Date()) throw new HttpError(400, 'The OTP has expired. Send a new one.');
  if ((l.pendingAttempts || 0) >= 5) throw new HttpError(400, 'Too many wrong OTPs. Send a new one.');
  const otp = String(req.body.otp || '').replace(/\D/g, '');
  if (crypto.createHash('sha256').update(`${TOKEN_SECRET}:${l.loanId}:p:${otp}`).digest('hex') !== l.pendingOtpHash) { l.pendingAttempts = (l.pendingAttempts || 0) + 1; await l.save(); throw new HttpError(400, `Wrong OTP. ${5 - l.pendingAttempts} tries left.`); }
  const now = new Date();
  if (p.type === 'renewal') {
    if (l.status !== 'sanctioned') throw new HttpError(400, 'The loan is no longer active.');
    const s = crystallize(l, now);
    // dues may have grown since the quote (a day passed); the renewal settles them as they stand now
    const dues = r2(s.interest + s.penal), paydown = r2(Math.max(0, s.principal - p.amount)), topUp = r2(Math.max(0, p.amount - s.principal));
    const net = r2(dues + paydown + p.processingFee - topUp + (p.firstEmi || 0));
    l.history = [...(l.history || []), { at: now, amount: l.amount, scheme: l.scheme, interestPct: l.interestPct, tenureMonths: l.tenureMonths, sanctionedAt: l.sanctionedAt, dueDate: l.dueDate, securityValue: l.securityValue, rate: l.rate, ltvActualPct: l.ltvActualPct }];
    l.txns = [...(l.txns || []), { txnId: nextTxnId(l), receiptNo: receiptNo(l), type: topUp > 0 ? 'topup' : 'renewal', at: now, amount: Math.abs(r2(net - (p.firstEmi || 0))), net: r2(net - (p.firstEmi || 0)), penal: s.penal, interest: s.interest, principal: paydown, topUp, processingFee: p.processingFee, mode: p.mode, ref: p.ref, by: req.user.id, balanceAfter: p.amount }];
    Object.assign(l, { originalAmount: l.originalAmount || l.amount, amount: p.amount, principalOut: p.amount, interestBal: 0, penalBal: 0, accruedTo: now, interestPaidThrough: now, scheme: p.scheme, interestPct: p.interestPct, tenureMonths: p.tenureMonths,
      sanctionedAt: now, dueDate: addMonths(now, p.tenureMonths), securityValue: p.securityValue, rate: p.rate, items: p.items, totals: p.totals, eligible: p.eligible, ltvPct: p.ltvPct, ltvActualPct: p.ltvActualPct, maturityAmount: p.maturityAmount,
      processingFee: p.processingFee, renewalCount: (l.renewalCount || 0) + 1, lastRenewedAt: now, otpVerifiedAt: now, notices: [] });
    l.tenureUnit = p.tenureUnit;
    if (p.scheme === 'emi') {
      l.emiTiming = p.emiTiming;
      setEmiSchedule(l, p.amount, now);
      if (l.emiTiming === 'advance') collectFirstEmi(l, new Date(now.getTime() + 1), p.mode, p.ref || 'With the renewal', req.user.id);
    } else Object.assign(l, { emi: undefined, emiStart: undefined, emiSchedule: undefined, emiTiming: undefined });
  } else if (p.type === 'release') {
    if (l.status !== 'closed') throw new HttpError(400, 'The loan is not in the repaid state.');
    const wd = workingDaysBetween(l.closedAt, now), late = Math.max(0, wd - RELEASE_DAYS);
    l.release = { at: now, by: req.user.id, otpVerifiedAt: now, collectedBy: p.collectedBy, remarks: p.remarks, workingDays: wd, delayDays: late, compensation: late * RELEASE_COMP_PER_DAY };
    Object.assign(l, { status: 'released', releasedAt: now });
    if (late) await notify([hoKey(req.user)], 'late', 'Gold released late', `${l.loanNo}: gold returned ${late} working day(s) late. Compensation due to the borrower: ${inr(late * RELEASE_COMP_PER_DAY)}.`, l.bookingId);
  }
  Object.assign(l, { pending: undefined, pendingOtpHash: undefined, pendingOtpExp: undefined, pendingAttempts: 0 });
  await servicedSave(l);
  res.json(loanView(l));
}));
// Notices to the borrower (printed and handed over or posted; SMS not connected)
const NOTICE_KINDS = { reminder: 'Reminder before the due date', overdue: 'Overdue notice', auction: 'Final notice before auction' };
app.post('/api/loans/:id/notices', auth('glo', 'ho'), wrap(async (req, res) => {
  const l = await loadServicedLoan(req, { glo: false });
  if (l.status !== 'sanctioned') throw new HttpError(400, 'Notices are for active loans.');
  const kind = NOTICE_KINDS[req.body.kind] ? req.body.kind : null;
  if (!kind) throw new HttpError(400, 'Choose the kind of notice.');
  const s = loanState(l), now = new Date();
  if (kind !== 'reminder' && s.dpd === 0) throw new HttpError(400, 'This loan is not overdue.');
  if (kind === 'auction' && !(l.notices || []).some(n => n.kind === 'overdue')) throw new HttpError(400, 'Send an overdue notice before the final auction notice.');
  const notice = { noticeId: `N${(l.notices || []).length + 1}`, kind, at: now, by: req.user.id, payable: s.payable, interest: s.interest, penal: s.penal, principal: s.principal, dpd: s.dpd,
    auctionAfter: kind === 'auction' ? addDays(now, l.noticeDays || 30) : undefined };
  l.notices = [...(l.notices || []), notice];
  await servicedSave(l);
  if (req.user.role === 'glo') await notify([hoKey(req.user)], 'info', NOTICE_KINDS[kind], `${l.loanNo} (${l.borrower.name}, ${l.branchName}): ${NOTICE_KINDS[kind].toLowerCase()} issued, ${inr(s.payable)} due, ${s.dpd} days past due.`, l.bookingId);
  res.status(201).json({ loan: loanView(l), notice });
}));
function addDays(d, n) { return new Date(new Date(d).getTime() + n * 86400000); }
function addMonths(d, n) { const x = new Date(d); const day = x.getDate(); x.setMonth(x.getMonth() + n); if (x.getDate() < day) x.setDate(0); return x; }
// Demo: 45 days of 22 karat rates so the loan desk works out of the box (marked "demo"; HO replaces them with real rates)
async function seedGoldRates(instId) {
  if (await GoldRate.findOne({ instId })) return;
  const docs = [];
  for (let i = 44; i >= 1; i--) { const date = istDay(new Date(Date.now() - i * 86400000)); docs.push({ key: `${instId}:${date}`, instId, date, rate22: Math.round(14600 + 180 * Math.sin(i / 6) + (44 - i) * 4), source: 'demo', setBy: 'demo' }); }
  await GoldRate.insertMany(docs);
}

// ---------- Notifications (popups) ----------
app.get('/api/events', auth(), wrap(async (req, res) => {
  const u = req.user;
  const key = u.role === 'ho' ? hoKey(u) : `${u.role}:${u.id}`;
  const after = req.query.after ? new Date(req.query.after) : new Date(Date.now() - 60 * 1000);
  res.json(await EventLog.find({ audience: key, createdAt: { $gt: after } }).sort({ createdAt: 1 }).limit(50));
}));

// ---------- Demo data reset (HO only) ----------
const CITY = 'Bengaluru';
const DEMO_GEO = { zone: 'South', state: 'Karnataka', district: 'Bengaluru Urban', city: CITY }; // all demo branches are in Bengaluru
const DEMO_BRANCHES = [
  ['DEMO0001', 'Koramangala', 12.9352, 77.6245], ['DEMO0002', 'Indiranagar', 12.9719, 77.6412],
  ['DEMO0003', 'Jayanagar', 12.9250, 77.5938], ['DEMO0004', 'Whitefield', 12.9698, 77.7500],
  ['DEMO0005', 'Malleshwaram', 13.0035, 77.5709]
];
const GLO_NAMES = ['Ananya Rao', 'Vikram Shetty', 'Priya Nair', 'Rahul Menon', 'Divya Iyer', 'Karthik Gowda', 'Sneha Kulkarni', 'Arjun Reddy', 'Meera Pillai', 'Rohan Desai'];
const AGENCIES = [
  ['AG01', 'Swarna Valuers Pvt Ltd', 'Suresh Kumar', { mode: 'per_case', disbursedPerCase: 400, notInterestedPerCase: 150 }],
  ['AG02', 'Kanaka Appraisal Services', 'Lakshmi Prasad', { mode: 'percent', percent: 0.1, notInterestedPerCase: 150 }],
  ['AG03', 'Hallmark Gold Assessors', 'Imran Khan', { mode: 'slab', notInterestedPerCase: 100, slabs: [{ upTo: 100000, amount: 250 }, { upTo: 500000, amount: 450 }, { upTo: 100000000, amount: 750 }] }]
];
const VALUER_NAMES = ['Ramesh Acharya', 'Ganesh Bhat', 'Manjunath S', 'Kavitha R', 'Prakash Jain', 'Sunil Hegde', 'Deepa Murthy', 'Naveen Kumar', 'Shobha Rani', 'Venkatesh Rao',
  'Farhan Ali', 'Lokesh Gowda', 'Asha Devi', 'Mohan Das', 'Rekha Shenoy', 'Harish Patil', 'Nandini M', 'Sanjay Soni', 'Tara Joseph', 'Girish Naik'];
// The NBFC and the co-operative bank: a small Bengaluru set each
const EXTRA_DEMO = {
  INST02: { ho: ['HO002', 'NBFC Head Office Admin'], branches: [['NBF0001', 'Basavanagudi', 12.9416, 77.5737], ['NBF0002', 'Yelahanka', 13.1007, 77.5963]],
    glos: [['GLO201', 'Shruti Hegde'], ['GLO202', 'Abdul Rahman']], agency: ['AG04', 'Nidhi Gold Appraisers', 'Ravi Shankar', { mode: 'per_case', disbursedPerCase: 375, notInterestedPerCase: 125 }],
    valuers: [['VAL021', 'Chetan Kamath'], ['VAL022', 'Geetha Bhandari'], ['VAL023', 'Yusuf Sheikh']] },
  INST03: { ho: ['HO003', 'Co-op Bank Head Office Admin'], branches: [['COP0001', 'Rajajinagar', 12.9915, 77.5545], ['COP0002', 'BTM Layout', 12.9166, 77.6101]],
    glos: [['GLO301', 'Pavan Kulkarni'], ['GLO302', 'Lata Shetty']], agency: ['AG05', 'Sahakar Valuation Services', 'Mahesh Bhat', { mode: 'per_case', disbursedPerCase: 300, notInterestedPerCase: 100 }],
    valuers: [['VAL024', 'Rajesh Poojary'], ['VAL025', 'Bhavana Shet'], ['VAL026', 'Anand Revankar']] }
};
// One regional login per level for the demo bank, all covering Bengaluru
const DEMO_REGIONS = [['ZN001', 'South Zone Office', 'zone', 'South'], ['ST001', 'Karnataka State Office', 'state', 'Karnataka'],
  ['DT001', 'Bengaluru Urban District Office', 'district', 'Bengaluru Urban'], ['CT001', 'Bengaluru City Office', 'city', CITY]];
const spread = (lat, lng, i) => { const angle = (i * 137) % 360 * Math.PI / 180, dist = 0.005 + (i % 7) * 0.008; return { lat: Math.round((lat + dist * Math.cos(angle)) * 10000) / 10000, lng: Math.round((lng + dist * Math.sin(angle)) * 10000) / 10000 }; };
const branchDoc = (instId, bankName, [code, area, lat, lng]) => ({ branchCode: code, branchName: `${area} Branch`, instId, bankName, locality: `${area}, ${CITY}`, ...DEMO_GEO,
  location: { type: 'Point', coordinates: [lng, lat] }, geofenceRadiusThreshold: '50', operatingHoursWindow: '09:30 AM - 04:30 PM' });
async function ensureInstitutions() {
  for (const [instId, name, category] of DEMO_INSTITUTIONS) if (!(await Institution.findOne({ instId }))) await Institution.create({ instId, name, category });
}
async function seedRegions() {
  for (const [userId, fullName, level, area] of DEMO_REGIONS) if (!(await RegionUser.findOne({ userId }))) await RegionUser.create({ userId, fullName, instId: DEFAULT_INST, level, area, passwordHash: hashPassword(DEFAULT_PASSWORD) });
}
// HO login, branches, GLOs, one agency and three valuers for the demo NBFC or co-operative bank
async function seedExtraInstitution(instId, sampleCount = 30) {
  const d = EXTRA_DEMO[instId], inst = await institutionOf(instId), pw = () => hashPassword(DEFAULT_PASSWORD);
  await getSettings(instId);
  if (!(await HoUser.findOne({ userId: d.ho[0] }))) await HoUser.create({ userId: d.ho[0], fullName: d.ho[1], instId, passwordHash: pw() });
  await Branch.insertMany(d.branches.map(b => branchDoc(instId, inst.name, b)));
  await GloUser.insertMany(d.glos.map(([id, name], i) => ({ employeeId: id, fullName: name, instId, contactMobile: `+91 98451 ${String(20001 + i + (instId === 'INST03' ? 10 : 0))}`, roleDesignation: 'Primary GLO', allocatedBranchCode: d.branches[i % d.branches.length][0], passwordHash: pw() })));
  const [aid, aname, officer, payout] = d.agency;
  await Agency.create({ agencyId: aid, agencyName: aname, instId, officerName: officer, contactMobile: `+91 99000 2000${aid.slice(-1)}`, gstin: `29ABCDE${1000 + Number(aid.slice(-1))}F1Z${aid.slice(-1)}`, pan: `ABCDE${1000 + Number(aid.slice(-1))}F`,
    address: `Gandhi Bazaar, ${CITY}`, cities: [CITY], payout, passwordHash: pw(), contractExpiry: new Date(Date.now() + 240 * 86400000) });
  await Valuer.insertMany(d.valuers.map(([id, name], i) => { const [, , lat, lng] = d.branches[i % d.branches.length];
    return { sysId: id, name, instId, instIds: [instId], contactMobile: `+91 97401 ${String(40001 + Number(id.slice(3)))}`, cities: [CITY], ...spread(lat, lng, i + 3), agencyId: aid, status: 'available', approval: 'approved', active: true, addedBy: `ho:${d.ho[0]}`, passwordHash: pw() }; }));
  await linkDemoShared(instId);
  return sampleCount ? addSampleCases(sampleCount, 30, instId) : { created: 0 };
}
// Demo: two of the bank's independent valuers also work for the NBFC and the co-operative bank (same login)
const DEMO_SHARED = { INST02: 'VAL016', INST03: 'VAL017' };
async function linkDemoShared(instId) {
  const v = await Valuer.findOne({ sysId: DEMO_SHARED[instId], instId: DEFAULT_INST, agencyId: null });
  if (v && !lendersOf(v).includes(instId)) { v.instIds = [...lendersOf(v), instId]; await v.save(); }
}

async function seedDemo() {
  await Promise.all([Institution, Branch, GloUser, Agency, Valuer, HoUser, RegionUser, Booking, EventLog, Settings, AuctionBatch, GoldRate, GoldLoan].map(m => m.deleteMany({})));
  await ensureInstitutions();
  await getSettings(DEFAULT_INST);
  const pw = () => hashPassword(DEFAULT_PASSWORD);
  await HoUser.create({ userId: 'HO001', fullName: 'Head Office Admin', instId: DEFAULT_INST, passwordHash: pw() });
  await Branch.insertMany(DEMO_BRANCHES.map(b => branchDoc(DEFAULT_INST, DEMO_BANK, b)));
  const glos = [];
  DEMO_BRANCHES.forEach(([code], i) => [0, 1].forEach(j => {
    const n = i * 2 + j;
    glos.push({ employeeId: `GLO${101 + n}`, fullName: GLO_NAMES[n], instId: DEFAULT_INST, contactMobile: `+91 98450 ${String(10001 + n)}`, roleDesignation: j === 0 ? 'Primary GLO' : 'Backup GLO', allocatedBranchCode: code, passwordHash: pw() });
  }));
  await GloUser.insertMany(glos);
  await Agency.insertMany(AGENCIES.map(([id, name, officer, payout], i) => ({
    agencyId: id, agencyName: name, instId: DEFAULT_INST, officerName: officer, contactMobile: `+91 99000 2000${i + 1}`, gstin: `29ABCDE${1000 + i}F1Z${i + 1}`, pan: `ABCDE${1000 + i}F`,
    address: `${['MG Road', 'Jayanagar 4th Block', 'Rajajinagar'][i]}, ${CITY}`, cities: [CITY], payout, passwordHash: pw(),
    contractExpiry: new Date(Date.now() + [300, 42, 170][i] * 86400000) // AG02 falls inside the 60-day alert window
  })));
  // 15 agency valuers + 5 independent, spread around the branches (0.5 to 6 km away)
  const valuers = VALUER_NAMES.map((name, i) => {
    const [, , lat, lng] = DEMO_BRANCHES[i % 5];
    return {
      sysId: `VAL${String(i + 1).padStart(3, '0')}`, name, instId: DEFAULT_INST, instIds: [DEFAULT_INST], contactMobile: `+91 97400 ${String(30001 + i)}`, cities: [CITY], ...spread(lat, lng, i),
      agencyId: i < 15 ? AGENCIES[Math.floor(i / 5)][0] : null, status: 'available', approval: 'approved', active: true, addedBy: 'ho:HO001', passwordHash: pw()
    };
  });
  await Valuer.insertMany(valuers);
  await seedRegions();
  const sample = await addSampleCases(100, 30, DEFAULT_INST);
  let extraCases = 0;
  for (const instId of Object.keys(EXTRA_DEMO)) extraCases += (await seedExtraInstitution(instId)).created;
  for (const inst of await Institution.find()) await seedGoldRates(inst.instId);
  return { branches: 5, glos: glos.length, agencies: AGENCIES.length, valuers: valuers.length, sampleCases: sample.created, otherInstitutions: Object.keys(EXTRA_DEMO).length, otherSampleCases: extraCases, password: DEFAULT_PASSWORD };
}

// ---------- Sample cases for demos: about a month of realistic history ----------
const CUSTOMER_NAMES = ['Lakshmi N', 'Mohammed Irfan', 'Savitha K', 'Raghavendra B', 'Fathima S', 'Chandrashekar M', 'Usha Rani', 'Joseph D', 'Pooja H', 'Nagaraj T', 'Shabana Begum', 'Kiran Kumar'];
const STONE_TYPES = ['Diamond', 'Ruby', 'Emerald', 'Pearl', 'Sapphire'];
const REJECT_REASONS = ['Purity below the bank\'s norm', 'KYC documents incomplete', 'Ornament type not accepted'];
const NI_REASONS = ['Offered amount too low', 'Customer comparing other lenders', 'Customer wanted a higher loan'];
function rng(seed) { let x = seed >>> 0; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296; }; }
async function addSampleCases(count = 100, days = 30, instId = DEFAULT_INST) {
  const R = rng(20261130 + (await Booking.countDocuments()));
  const pick = arr => arr[Math.floor(R() * arr.length)], between = (a, b) => a + R() * (b - a);
  const q = { instId };
  const [branches, glos, valuers, agencies, s] = await Promise.all([Branch.find(q), GloUser.find(q), Valuer.find({ instIds: instId }), Agency.find(q), getSettings(instId)]);
  const codes = new Set(branches.map(b => b.branchCode));
  const pool = valuers.filter(v => bookable(v));
  if (!branches.length || !pool.length) throw new HttpError(400, 'Add branches and valuers before generating sample cases.');
  const payoutOf = Object.fromEntries(agencies.map(a => [a.agencyId, a.payout]));
  const agencyHere = v => (v.agencyId && payoutOf[v.agencyId] ? v.agencyId : null); // a shared valuer's agency belongs to another lender
  // working-hour request times over the last `days` days (IST, Mon-Sat), oldest first
  const now = Date.now(), times = [];
  while (times.length < count) {
    const dayStart = Math.floor((now + IST_MS) / 86400000) * 86400000 - IST_MS - Math.floor(R() * days) * 86400000;
    if (new Date(dayStart + IST_MS).getUTCDay() === 0) continue; // Sunday
    const t = dayStart + (9.75 + R() * 6) * 3600000;
    if (t < now - 3 * 3600000) times.push(t);
  }
  times.sort((a, b) => a - b);
  const usedIds = new Set((await Booking.find({}).select('bookingId').lean()).map(b => b.bookingId));
  const refCounters = {}, docs = [], declineCount = {};
  const own = pool.filter(v => (v.instId || DEFAULT_INST) === instId);
  const blockedPick = own.find(v => !v.agencyId) || own[own.length - 1] || pool[pool.length - 1]; // one valuer racks up declines at one branch, to show a block
  for (let i = 0; i < times.length; i++) {
    const t = new Date(times[i]);
    // Whitefield gets one dominant valuer, so the concentration flag shows
    const branch = i % 9 === 0 ? branches.find(b => /Whitefield/.test(b.branchName)) || pick(branches) : branches[i % branches.length];
    const [bLng, bLat] = branch.location.coordinates;
    const glo = pick(glos.filter(g => g.allocatedBranchCode === branch.branchCode).concat(glos.length ? [] : [])) || glos[0];
    const all = pool.filter(v => servesBranch(v, branch, codes)).map(v => ({ v, d: km(bLat, bLng, v.lat, v.lng) })).sort((a, b) => a.d - b.d);
    if (!all.length || !glo) continue;
    // who was free at that moment: each valuer is busy or offline about 65% of the time
    const whitefield = /Whitefield/.test(branch.branchName);
    let near = all.filter((x, k) => (whitefield && k === 0) || R() > 0.65);
    if (!near.length) near = [all[0]];
    let rank = R() < 0.78 ? 1 : 2 + Math.floor(R() * Math.min(3, near.length - 1));
    if (whitefield && R() < 0.6) rank = 1; // one valuer gets most of Whitefield's work, so the concentration flag shows
    rank = Math.min(rank, near.length);
    const { v, d } = near[rank - 1];
    const prefix = refPrefix(t);
    if (refCounters[prefix] == null) { const last = await Booking.findOne({ refId: new RegExp('^' + prefix + '-') }).sort({ refId: -1 }).select('refId').lean(); refCounters[prefix] = last ? parseInt(last.refId.split('-')[2], 10) : 0; }
    let bookingId; do { bookingId = 'BK-' + Math.floor(100000 + R() * 900000); } while (usedIds.has(bookingId)); usedIds.add(bookingId);
    const b = { bookingId, refId: `${prefix}-${String(++refCounters[prefix]).padStart(4, '0')}`, instId, branchCode: branch.branchCode, gloId: glo.employeeId,
      valuerSysId: v.sysId, agencyId: agencyHere(v), distanceKm: Math.round(d * 100) / 100, pickedRank: rank, nearestValuerSysId: near[0].v.sysId,
      nearestDistanceKm: Math.round(near[0].d * 100) / 100, requestedAt: t, timestamp: t, trackingMode: 'gps', sample: true,
      customerName: R() < 0.5 ? pick(CUSTOMER_NAMES) : undefined };
    const at = mins => new Date(t.getTime() + mins * 60000);
    const respond = between(0.3, 2.5);
    const roll = R();
    if (roll < 0.06) { // valuer declined
      Object.assign(b, { status: 'rejected', respondedAt: at(respond) });
      declineCount[v.sysId] = (declineCount[v.sysId] || 0) + 1;
    } else {
      const eta = Math.max(5, Math.round(d * 4 + between(2, 6)));
      Object.assign(b, { status: 'accepted', respondedAt: at(respond), acceptedAt: at(respond), etaMins: eta });
      const late = R() < 0.12 ? Math.round(between(s.lateGraceMins + 3, s.lateGraceMins + 35)) : -Math.round(between(0, 3));
      if (roll < 0.10) { // valuer cancelled after accepting
        Object.assign(b, { status: 'cancelled_by_valuer', cancelledAt: at(respond + between(3, 10)), cancelledBy: `valuer:${v.sysId}`, cancelReason: pick(['Stuck at another branch', 'Vehicle breakdown', 'Family emergency']) });
        declineCount[v.sysId] = (declineCount[v.sysId] || 0) + 1;
      } else if (roll < 0.14) { // valuer did not turn up; GLO cancelled
        Object.assign(b, { status: 'cancelled_by_glo', cancelledAt: at(respond + eta + s.lateGraceMins + between(10, 25)), cancelledBy: `glo:${glo.employeeId}`, cancelReason: 'Valuer not arriving', noShow: true, lateNotifiedAt: at(respond + eta + s.lateGraceMins + 1) });
      } else {
        const arrive = respond + eta + late;
        const items = 1 + Math.floor(R() * 5), gross = Math.round(between(6, 25) * items * 1000) / 1000;
        const stone = R() < 0.4 ? Math.round(gross * between(0.01, 0.08) * 1000) / 1000 : 0;
        const karat = pick([22, 22, 22, 22, 20, 18, 24]), net = Math.round((gross - stone) * 1000) / 1000;
        const value = Math.round(net * 9000 * karat / 22 / 100) * 100;
        const started = arrive + between(1, 4), valued = started + between(8, 25);
        Object.assign(b, { status: 'valued', arrivedAt: at(arrive), lateByMins: Math.max(0, late), checkinDistanceM: Math.round(between(5, 45)), faceDistance: Math.round(between(0.18, 0.4) * 1000) / 1000, faceAttempts: 1,
          startedAt: at(started), valuedAt: at(valued), itemCount: items, grossWeightG: gross, stoneWeightG: stone, netWeightG: net, karat, valuationAmount: value,
          preciousStones: stone && R() < 0.4 ? [{ type: pick(STONE_TYPES), weightCt: Math.round(between(0.1, 1.5) * 100) / 100 }] : [],
          lateNotifiedAt: late > s.lateGraceMins ? at(respond + eta + s.lateGraceMins + 1) : undefined });
        const recent = times[i] > now - 26 * 3600000 && R() < 0.5; // a few recent ones still waiting for closure
        if (!recent) {
          const o = R(), outcome = o < 0.74 ? 'disbursed' : o < 0.9 ? 'not_interested' : 'rejected';
          const loan = outcome === 'disbursed' ? Math.round(value * between(0.6, 0.75) / 1000) * 1000 : null;
          Object.assign(b, { status: 'closed_' + outcome, lan: 'GL26' + String(10000000 + Math.floor(R() * 89999999)), loanAmount: loan,
            fee: computeFee(agencyHere(v) ? payoutOf[v.agencyId] : s.independentPayout, outcome, loan),
            closedAt: at(valued + (outcome === 'disbursed' ? between(12, 55) : between(3, 15))),
            closeReason: outcome === 'rejected' ? pick(REJECT_REASONS) : outcome === 'not_interested' ? pick(NI_REASONS) : undefined });
          if (R() < 0.8) { const r = late > s.lateGraceMins ? pick([2, 3, 3]) : pick([4, 4, 5, 5, 5, 3]); Object.assign(b, { rating: r, ratedAt: b.closedAt, ratingComment: r <= 3 ? 'Arrived much later than promised' : '' }); }
        }
      }
    }
    docs.push(b);
  }
  // three declines by one valuer at Indiranagar: crosses the block limit, so a blocked pair shows up
  const indira = branches.find(b => /Indiranagar/.test(b.branchName)) || branches[0];
  const gl = glos.find(g => g.allocatedBranchCode === indira.branchCode) || glos[0];
  for (let k = 0; k < (s.blockAfterDeclines || 3); k++) {
    const t = new Date(times[Math.floor(times.length * (0.3 + k * 0.2))]);
    const prefix = refPrefix(t);
    if (refCounters[prefix] == null) refCounters[prefix] = 0;
    let bookingId; do { bookingId = 'BK-' + Math.floor(100000 + R() * 900000); } while (usedIds.has(bookingId)); usedIds.add(bookingId);
    docs.push({ bookingId, refId: `${prefix}-${String(++refCounters[prefix]).padStart(4, '0')}`, instId, branchCode: indira.branchCode, gloId: gl.employeeId, valuerSysId: blockedPick.sysId, agencyId: agencyHere(blockedPick),
      distanceKm: Math.round(km(indira.location.coordinates[1], indira.location.coordinates[0], blockedPick.lat, blockedPick.lng) * 100) / 100, status: 'rejected', requestedAt: t, timestamp: t, respondedAt: new Date(t.getTime() + 60000), sample: true });
    declineCount[blockedPick.sysId] = (declineCount[blockedPick.sysId] || 0) + 1;
  }
  // refIds must follow request order within a day: renumber per day after the extra declines were slotted in
  const byDay = {};
  docs.sort((a, b) => a.requestedAt - b.requestedAt).forEach(b => (byDay[refPrefix(b.requestedAt)] = byDay[refPrefix(b.requestedAt)] || []).push(b));
  for (const [prefix, list] of Object.entries(byDay)) {
    const last = await Booking.findOne({ refId: new RegExp('^' + prefix + '-'), sample: { $ne: true } }).sort({ refId: -1 }).select('refId').lean();
    let n = last ? parseInt(last.refId.split('-')[2], 10) : 0;
    const existingSample = await Booking.countDocuments({ refId: new RegExp('^' + prefix + '-'), sample: true });
    n += existingSample;
    list.forEach(b => { b.refId = `${prefix}-${String(++n).padStart(4, '0')}`; });
  }
  await Booking.insertMany(docs);
  for (const [sysId, n] of Object.entries(declineCount)) await Valuer.updateOne({ sysId }, { $inc: { rejectionsCount: n } });
  await Valuer.updateOne({ sysId: blockedPick.sysId }, { $addToSet: { blacklistedBranchCodes: indira.branchCode } });
  return { created: docs.length };
}
app.post('/api/admin/sample-cases', auth('ho'), wrap(async (req, res) => {
  const n = Math.min(300, Math.max(10, Math.round(num(req.body.count) || 100)));
  res.json(await addSampleCases(n, 30, instOf(req.user)));
}));

app.post('/api/admin/reset-demo', auth('ho'), wrap(async (req, res) => res.json(await seedDemo())));

// One-time bootstrap and data upgrades
async function upgradeData() {
  if (!(await HoUser.countDocuments())) { console.log('No HO user found, seeding demo data.'); console.log(await seedDemo()); }
  // v9: institutions. Everything from before belongs to the demo bank; settings move from "main" to the bank's ID.
  await ensureInstitutions();
  if (!(await Settings.findOne({ key: DEFAULT_INST })) && (await Settings.findOne({ key: 'main' }))) await Settings.updateOne({ key: 'main' }, { key: DEFAULT_INST });
  for (const M of [Branch, GloUser, Agency, Valuer, Booking, HoUser]) await M.updateMany({ $or: [{ instId: { $exists: false } }, { instId: null }] }, { instId: DEFAULT_INST });
  await Branch.updateMany({ instId: DEFAULT_INST, $or: [{ state: { $exists: false } }, { state: null }, { state: '' }], city: /^(bengaluru|bangalore)$/i }, DEMO_GEO);
  await seedRegions();
  // v10: valuers can work for several lenders
  for (const v of await Valuer.find({ $or: [{ instIds: { $exists: false } }, { instIds: { $size: 0 } }] })) { v.instIds = [v.instId || DEFAULT_INST]; await v.save(); }
  for (const instId of Object.keys(EXTRA_DEMO)) if (!(await Branch.countDocuments({ instId }))) console.log(`Seeding demo ${instId}:`, await seedExtraInstitution(instId));
  if (!(await Institution.findOne({ instId: DEFAULT_INST, sharedDemoDone: true }))) { for (const instId of Object.keys(DEMO_SHARED)) await linkDemoShared(instId); await Institution.updateOne({ instId: DEFAULT_INST }, { sharedDemoDone: true }); }
  await getSettings();
  // v12: gold loan desk. Settings get loanDeskOn (co-op banks on); demo rate history if an institution has none.
  for (const inst of await Institution.find()) { await getSettings(inst.instId); await seedGoldRates(inst.instId); }
  await Branch.updateMany({ $or: [{ bankName: 'BMV Demo Bank' }, { bankName: { $exists: false } }, { bankName: null }] }, { bankName: DEMO_BANK });
  await Valuer.updateMany({ approval: { $exists: false } }, { approval: 'approved' });
  await Valuer.updateMany({ active: { $exists: false } }, { active: true });
  // v4/v5 "completed" = valuer submitted the valuation; the GLO now closes the case separately
  const legacy = await Booking.find({ status: 'completed' });
  for (const b of legacy) { b.status = 'valued'; b.valuedAt = b.valuedAt || b.completedAt; await b.save(); }
  if (legacy.length) console.log(`Moved ${legacy.length} completed bookings to "valued" (awaiting closure).`);
  for (const [id, , , payout] of AGENCIES) await Agency.updateOne({ agencyId: id, 'payout.disbursedPerCase': { $exists: false }, 'payout.percent': { $exists: false } }, { payout });
  for (const [id, days] of [['AG01', 300], ['AG02', 42], ['AG03', 170]]) await Agency.updateOne({ agencyId: id, contractExpiry: { $exists: false } }, { contractExpiry: new Date(Date.now() + days * 86400000) });
  const missing = await Booking.find({ $or: [{ refId: { $exists: false } }, { refId: null }] }).sort({ requestedAt: 1 });
  for (const b of missing) { b.refId = await nextRefId(b.requestedAt || b.timestamp || new Date()); await b.save(); }
}
mongoose.connection.once('open', () => upgradeData().catch(e => console.error('Data upgrade failed:', e.message)));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`BookMyValuer running on port ${PORT}`));
