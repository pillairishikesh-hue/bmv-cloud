// BookMyValuer API + web app server (v6: agency onboarding + HO approval, valuation stages, billing, risk)
// Roles: ho (head office), glo (gold loan officer), valuer, agency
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

// ---------- Schemas ----------
const payoutSchema = new mongoose.Schema({
  mode: { type: String, default: 'per_case' }, // per_case | percent | slab
  disbursedPerCase: { type: Number, default: 0 }, // flat fee for a disbursed case (per_case mode)
  notInterestedPerCase: { type: Number, default: 0 }, // flat fee when the customer did not take the loan (all modes)
  percent: { type: Number, default: 0 }, // % of disbursed loan amount (percent mode)
  slabs: { type: [{ upTo: Number, amount: Number }], default: [] } // fee by loan amount band (slab mode)
}, { _id: false });

const settingsSchema = new mongoose.Schema({
  key: { type: String, unique: true, default: 'main' },
  approvalMode: { type: String, default: 'agency_with_ho_approval' }, // agency_with_ho_approval | ho_only
  maxValuerSharePct: { type: Number, default: 30 }, // risk flag when one valuer does more than this share of a branch's cases
  valuerIdPrefix: { type: String, default: 'VAL' },
  agencyIdPrefix: { type: String, default: 'AG' },
  independentPayout: { type: payoutSchema, default: () => ({}) }
}, { collection: 'Settings' });
const Settings = mongoose.model('Settings', settingsSchema);

const branchSchema = new mongoose.Schema({
  branchCode: { type: String, unique: true, required: true },
  branchName: { type: String, required: true },
  bankName: String,
  locality: String,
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
  active: { type: Boolean, default: true },
  passwordHash: String
}, { collection: 'Valuer Agency' });
const Agency = mongoose.model('Agency', agencySchema);

const valuerSchema = new mongoose.Schema({
  sysId: { type: String, unique: true, required: true },
  name: { type: String, required: true },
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
  rejectionsCount: { type: Number, default: 0 },
  blacklistedBranchCodes: { type: [String], default: [] },
  facePhoto: String,
  faceDescriptor: [Number],
  lastLat: Number, lastLng: Number, lastLocAt: Date,
  passwordHash: String
}, { collection: 'Valuer' });
const Valuer = mongoose.model('Valuer', valuerSchema);

const hoSchema = new mongoose.Schema({
  userId: { type: String, unique: true, required: true },
  fullName: String,
  passwordHash: String
}, { collection: 'HO' });
const HoUser = mongoose.model('HO', hoSchema);

const bookingSchema = new mongoose.Schema({
  bookingId: { type: String, unique: true, required: true },
  refId: String, // auto-generated reference for every request, e.g. REF-261127-0003
  repeatOf: String, // refId of an earlier booking when the customer came back for a fresh valuation
  branchCode: String,
  gloId: String,
  valuerSysId: String,
  agencyId: String,
  lan: String, // loan account / application number: optional at booking, required at closure
  distanceKm: Number,
  pickedRank: Number, // 1 = GLO picked the nearest available valuer
  nearestValuerSysId: String,
  nearestDistanceKm: Number,
  // requested | accepted (en route) | arrived | in_progress | valued | closed_disbursed | closed_not_interested | rejected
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
  checkinPhoto: String,
  faceDistance: Number,
  faceAttempts: { type: Number, default: 0 },
  checkinDistanceM: Number,
  timestamp: { type: Date, default: Date.now }
}, { collection: 'Booking' });
const Booking = mongoose.model('Booking', bookingSchema);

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
  await EventLog.create({ audience: [...new Set(audience.filter(Boolean))], type, title, message, bookingId });
}
const HEAVY = ['passwordHash', 'facePhoto', 'faceDescriptor', 'kycDoc', 'authorityLetter', 'agreementDoc'];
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
function fileField(v, label) {
  if (!v) return undefined;
  if (typeof v !== 'string' || !/^data:(image\/(png|jpe?g|webp)|application\/pdf);base64,/.test(v)) throw new HttpError(400, `${label} must be a PDF or image file.`);
  if (v.length > MAX_FILE_CHARS) throw new HttpError(400, `${label} is too large. Keep files under 2 MB.`);
  return v;
}
async function getSettings() {
  let s = await Settings.findOne({ key: 'main' });
  if (!s) s = await Settings.create({ key: 'main', independentPayout: { mode: 'per_case', disbursedPerCase: 350, notInterestedPerCase: 150 } });
  return s;
}
function cleanPayout(p = {}) {
  const mode = ['per_case', 'percent', 'slab'].includes(p.mode) ? p.mode : 'per_case';
  const slabs = (Array.isArray(p.slabs) ? p.slabs : []).map(s => ({ upTo: num(s.upTo), amount: num(s.amount) }))
    .filter(s => s.upTo > 0 && s.amount >= 0).sort((a, b) => a.upTo - b.upTo);
  if (mode === 'slab' && !slabs.length) throw new HttpError(400, 'Add at least one slab (loan amount up to, fee).');
  return { mode, disbursedPerCase: num(p.disbursedPerCase) || 0, notInterestedPerCase: num(p.notInterestedPerCase) || 0, percent: num(p.percent) || 0, slabs };
}
// Fee for one closed case, from the agency's payout grid (or the independent-valuer grid)
function computeFee(p, outcome, loanAmount) {
  if (!p) return 0;
  if (outcome === 'not_interested') return p.notInterestedPerCase || 0;
  if (p.mode === 'percent') return Math.round((loanAmount || 0) * (p.percent || 0) / 100);
  if (p.mode === 'slab') {
    const slabs = [...(p.slabs || [])].sort((a, b) => a.upTo - b.upTo);
    if (!slabs.length) return 0;
    return (slabs.find(s => (loanAmount || 0) <= s.upTo) || slabs[slabs.length - 1]).amount;
  }
  return p.disbursedPerCase || 0;
}
// Can this valuer serve this branch? Branch mapping wins over city mapping; no mapping = any branch.
function servesBranch(v, branch) {
  if (v.branchCodes && v.branchCodes.length) return v.branchCodes.includes(branch.branchCode);
  if (v.cities && v.cities.length) return v.cities.map(c => c.toLowerCase()).includes(String(branch.city || '').toLowerCase());
  return true;
}
const bookable = v => v.approval !== 'pending' && v.approval !== 'rejected' && v.active !== false;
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
async function candidatesFor(branch, gloId) {
  const [bLng, bLat] = branch.location.coordinates;
  const rejectedBy = await Booking.distinct('valuerSysId', { gloId, status: 'rejected' });
  const valuers = (await Valuer.find({ sysId: { $nin: rejectedBy } })).filter(v => bookable(v) && servesBranch(v, branch));
  return {
    hidden: rejectedBy.length,
    list: valuers.map(v => ({ v, distanceKm: km(bLat, bLng, v.lat, v.lng), blacklisted: v.blacklistedBranchCodes.includes(branch.branchCode) })).sort((a, b) => a.distanceKm - b.distanceKm)
  };
}

// ---------- Auth ----------
app.post('/api/login', wrap(async (req, res) => {
  const { role, id, password } = req.body;
  const uid = String(id || '').trim();
  let user = null, profile = null;
  if (role === 'ho') { user = await HoUser.findOne({ userId: uid }); profile = user && { id: user.userId, name: user.fullName }; }
  if (role === 'glo') {
    user = await GloUser.findOne({ employeeId: uid });
    if (user) { const b = await Branch.findOne({ branchCode: user.allocatedBranchCode }); profile = { id: user.employeeId, name: user.fullName, branchCode: user.allocatedBranchCode, branchName: b ? b.branchName : '', bankName: b ? b.bankName || DEMO_BANK : DEMO_BANK }; }
  }
  if (role === 'valuer') { user = await Valuer.findOne({ sysId: uid }); profile = user && { id: user.sysId, name: user.name, agencyId: user.agencyId }; }
  if (role === 'agency') { user = await Agency.findOne({ agencyId: uid }); profile = user && { id: user.agencyId, name: user.agencyName }; }
  if (!user || !checkPassword(password, user.passwordHash)) return res.status(401).json({ message: 'Wrong ID or password.' });
  if (role === 'valuer' && user.approval === 'pending') return res.status(403).json({ message: 'Your profile is waiting for head office approval.' });
  if (role === 'valuer' && user.approval === 'rejected') return res.status(403).json({ message: 'Your profile was not approved. Please contact your agency.' });
  if (role === 'valuer' && user.active === false) return res.status(403).json({ message: 'Your profile has been disengaged. Please contact your agency.' });
  if (role === 'agency' && user.active === false) return res.status(403).json({ message: 'This agency is not active.' });
  const session = { role, ...profile };
  res.json({ token: signToken(session), user: session });
}));

// ---------- Settings ----------
app.get('/api/settings', auth(), wrap(async (req, res) => res.json(await getSettings())));
app.put('/api/settings', auth('ho'), wrap(async (req, res) => {
  const s = await getSettings();
  const b = req.body;
  if (b.approvalMode) s.approvalMode = b.approvalMode === 'ho_only' ? 'ho_only' : 'agency_with_ho_approval';
  if (b.maxValuerSharePct != null) { const p = num(b.maxValuerSharePct); if (!(p > 0 && p <= 100)) throw new HttpError(400, 'Maximum share must be between 1 and 100%.'); s.maxValuerSharePct = p; }
  if (b.valuerIdPrefix) s.valuerIdPrefix = String(b.valuerIdPrefix).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6) || 'VAL';
  if (b.agencyIdPrefix) s.agencyIdPrefix = String(b.agencyIdPrefix).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6) || 'AG';
  if (b.independentPayout) s.independentPayout = cleanPayout(b.independentPayout);
  await s.save();
  res.json(s);
}));

// ---------- Directory ----------
app.get('/api/branches', auth(), wrap(async (req, res) => res.json(await Branch.find({}).sort({ branchCode: 1 }))));
app.get('/api/glos', auth(), wrap(async (req, res) => res.json((await GloUser.find({}).sort({ employeeId: 1 })).map(strip))));
app.get('/api/agencies', auth(), wrap(async (req, res) => {
  const docs = await Agency.find({}).sort({ agencyId: 1 });
  res.json(docs.map(d => { const o = strip(d); if (!['ho', 'agency'].includes(req.user.role) || (req.user.role === 'agency' && o.agencyId !== req.user.id)) { delete o.payout; delete o.gstin; delete o.pan; } return o; }));
}));
app.get('/api/valuers', auth(), wrap(async (req, res) => {
  const u = req.user;
  const filter = u.role === 'agency' ? { agencyId: u.id } : {};
  let docs = await Valuer.find(filter).sort({ sysId: 1 });
  if (u.role === 'glo' || u.role === 'valuer') docs = docs.filter(bookable);
  res.json(docs.map(strip));
}));
// View an uploaded document (HO, or the agency that owns it)
app.get('/api/docs/:kind/:id/:field', auth('ho', 'agency'), wrap(async (req, res) => {
  const { kind, id, field } = req.params;
  let doc = null;
  if (kind === 'valuer' && ['kycDoc', 'authorityLetter'].includes(field)) doc = await Valuer.findOne({ sysId: id });
  if (kind === 'agency' && field === 'agreementDoc') doc = await Agency.findOne({ agencyId: id });
  if (!doc || !doc[field]) throw new HttpError(404, 'Document not found.');
  if (req.user.role === 'agency' && (doc.agencyId !== req.user.id)) throw new HttpError(403, 'You cannot view this document.');
  res.json({ dataUrl: doc[field] });
}));

// ---------- Onboarding: branches, GLOs and agencies (HO only) ----------
app.post('/api/branches', auth('ho'), wrap(async (req, res) => {
  const b = req.body;
  res.status(201).json(await Branch.create({ ...b, bankName: b.bankName || DEMO_BANK }));
}));
app.post('/api/glos', auth('ho'), wrap(async (req, res) => {
  const g = await GloUser.create({ ...req.body, passwordHash: hashPassword(req.body.password || DEFAULT_PASSWORD) });
  res.status(201).json(strip(g));
}));
app.post('/api/agencies', auth('ho'), wrap(async (req, res) => {
  const s = await getSettings();
  const b = req.body;
  const agencyId = String(b.agencyId || '').trim() || await nextId(Agency, 'agencyId', s.agencyIdPrefix, 2);
  const a = await Agency.create({
    agencyId, agencyName: b.agencyName, officerName: b.officerName, contactMobile: b.contactMobile, email: b.email,
    gstin: String(b.gstin || '').toUpperCase(), pan: String(b.pan || '').toUpperCase(), address: b.address, cities: list(b.cities),
    payout: cleanPayout(b.payout), agreementDoc: fileField(b.agreementDoc, 'Agreement'), agreementName: b.agreementName,
    passwordHash: hashPassword(b.password || DEFAULT_PASSWORD)
  });
  res.status(201).json(strip(a));
}));
app.put('/api/agencies/:id/payout', auth('ho'), wrap(async (req, res) => {
  const a = await Agency.findOne({ agencyId: req.params.id });
  if (!a) throw new HttpError(404, 'Agency not found.');
  a.payout = cleanPayout(req.body); await a.save();
  res.json(strip(a));
}));

// ---------- Onboarding: valuers (HO, or agency with HO approval) ----------
async function createValuer(user, b, s) {
  if (user.role === 'agency' && s.approvalMode === 'ho_only') throw new HttpError(403, 'Your bank adds valuers through head office. Please send the details to head office.');
  const lat = num(b.lat), lng = num(b.lng);
  if (!b.name || !String(b.name).trim()) throw new HttpError(400, 'Valuer name is required.');
  if (!(lat > -90 && lat < 90 && lng > -180 && lng < 180) || (!lat && !lng)) throw new HttpError(400, `Base location missing for ${b.name}. Enter an address and press Locate, or give latitude and longitude.`);
  const agencyId = user.role === 'agency' ? user.id : (b.agencyId || null);
  if (agencyId && !(await Agency.findOne({ agencyId }))) throw new HttpError(400, `Agency ${agencyId} not found.`);
  const sysId = String(b.sysId || '').trim() || await nextId(Valuer, 'sysId', s.valuerIdPrefix, 3);
  const pending = user.role === 'agency' && s.approvalMode === 'agency_with_ho_approval';
  return Valuer.create({
    sysId, name: String(b.name).trim(), contactMobile: b.contactMobile, email: b.email, baseAddress: b.baseAddress, lat, lng, agencyId,
    branchCodes: list(b.branchCodes), cities: list(b.cities), kycIdType: b.kycIdType, kycIdNumber: b.kycIdNumber,
    kycDoc: fileField(b.kycDoc, 'KYC copy'), authorityLetter: fileField(b.authorityLetter, 'Authority letter'),
    approval: pending ? 'pending' : 'approved', addedBy: `${user.role}:${user.id}`,
    approvedBy: pending ? undefined : `${user.role}:${user.id}`, approvedAt: pending ? undefined : new Date(),
    passwordHash: hashPassword(b.password || DEFAULT_PASSWORD)
  });
}
app.post('/api/valuers', auth('ho', 'agency'), wrap(async (req, res) => {
  const s = await getSettings();
  const v = await createValuer(req.user, req.body, s);
  if (v.approval === 'pending') await notify(['ho'], 'approval', 'Valuer waiting for approval', `${req.user.name} added ${v.name} (${v.sysId}). Review it under Onboarding, Approvals.`);
  res.status(201).json(strip(v));
}));
// Bulk upload from Excel/CSV (rows already parsed in the browser)
app.post('/api/valuers/bulk', auth('ho', 'agency'), wrap(async (req, res) => {
  const s = await getSettings();
  const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 500) : [];
  if (!rows.length) throw new HttpError(400, 'The file has no valuer rows.');
  const created = [], errors = [];
  for (let i = 0; i < rows.length; i++) {
    try { created.push(strip(await createValuer(req.user, rows[i], s)).sysId); }
    catch (e) { errors.push({ row: i + 2, name: rows[i].name || '', message: e.code === 11000 ? 'This valuer ID already exists.' : e.message }); }
  }
  const pending = req.user.role === 'agency' && s.approvalMode === 'agency_with_ho_approval';
  if (created.length && pending) await notify(['ho'], 'approval', 'Valuers waiting for approval', `${req.user.name} uploaded ${created.length} valuers. Review them under Onboarding, Approvals.`);
  res.json({ created, errors, pending });
}));
async function valuerForManager(req) {
  const v = await Valuer.findOne({ sysId: req.params.id });
  if (!v) throw new HttpError(404, 'Valuer not found.');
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
  await notify(['ho', v.agencyId && `agency:${v.agencyId}`].filter(k => k !== `${req.user.role}:${req.user.id}` && !(req.user.role === 'ho' && k === 'ho')), 'disengaged', 'Valuer disengaged',
    `${req.user.name} disengaged ${v.name} (${v.sysId})${v.disengagedReason ? ': ' + v.disengagedReason : '.'}`);
  res.json(strip(v));
}));
app.post('/api/valuers/:id/reengage', auth('ho'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  v.active = true; v.status = 'available'; v.disengagedReason = undefined; v.disengagedAt = undefined; await v.save();
  res.json(strip(v));
}));
app.put('/api/valuers/:id/mapping', auth('ho', 'agency'), wrap(async (req, res) => {
  const v = await valuerForManager(req);
  v.branchCodes = list(req.body.branchCodes); v.cities = list(req.body.cities); await v.save();
  res.json(strip(v));
}));

// ---------- Matching: valuers near the GLO's branch ----------
app.get('/api/matches', auth('glo'), wrap(async (req, res) => {
  const branch = await Branch.findOne({ branchCode: req.user.branchCode });
  if (!branch) return res.status(400).json({ message: 'Your branch was not found.' });
  const c = await candidatesFor(branch, req.user.id);
  const rated = await Booking.aggregate([{ $match: { rating: { $gte: 1 } } }, { $group: { _id: '$valuerSysId', avg: { $avg: '$rating' }, n: { $sum: 1 } } }]);
  const ratingMap = Object.fromEntries(rated.map(r => [r._id, r]));
  res.json({ branch, hiddenAfterRejection: c.hidden, valuers: c.list.map(({ v, distanceKm, blacklisted }) => ({
    ...strip(v), distanceKm, blacklisted, avgRating: ratingMap[v.sysId] ? ratingMap[v.sysId].avg : null, ratingCount: ratingMap[v.sysId] ? ratingMap[v.sysId].n : 0
  })) });
}));

// ---------- Bookings ----------
app.get('/api/bookings', auth(), wrap(async (req, res) => {
  const u = req.user;
  const filter = u.role === 'glo' ? { branchCode: u.branchCode } : u.role === 'valuer' ? { valuerSysId: u.id } : u.role === 'agency' ? { agencyId: u.id } : {};
  const rows = await Booking.find(filter).select('-checkinPhoto').sort({ requestedAt: -1 }).limit(1000).lean();
  const [glos, branches] = await Promise.all([GloUser.find({ employeeId: { $in: [...new Set(rows.map(b => b.gloId))] } }).select('employeeId fullName').lean(), Branch.find({ branchCode: { $in: [...new Set(rows.map(b => b.branchCode))] } }).select('branchCode bankName').lean()]);
  const gloName = Object.fromEntries(glos.map(g => [g.employeeId, g.fullName]));
  const bankName = Object.fromEntries(branches.map(b => [b.branchCode, b.bankName || DEMO_BANK]));
  res.json(rows.map(b => ({ ...b, gloName: gloName[b.gloId] || b.gloId, bankName: bankName[b.branchCode] || DEMO_BANK })));
}));

app.post('/api/bookings', auth('glo'), wrap(async (req, res) => {
  const { valuerSysId, lan, repeatOf } = req.body;
  const branch = await Branch.findOne({ branchCode: req.user.branchCode });
  if (!branch) throw new HttpError(400, 'Your branch was not found.');
  const v = await Valuer.findOne({ sysId: valuerSysId });
  if (!v || !bookable(v) || !servesBranch(v, branch)) throw new HttpError(400, 'This valuer is not available for your branch.');
  if (v.status !== 'available') throw new HttpError(400, `${v.name} is not available right now.`);
  if (v.blacklistedBranchCodes.includes(branch.branchCode)) throw new HttpError(400, 'This valuer is blocked for your branch.');
  // Record whether the GLO picked the nearest available valuer (for risk & compliance)
  const c = await candidatesFor(branch, req.user.id);
  const avail = c.list.filter(x => x.v.status === 'available' && !x.blacklisted);
  const rank = avail.findIndex(x => x.v.sysId === v.sysId) + 1;
  const [bLng, bLat] = branch.location.coordinates;
  const booking = await Booking.create({
    bookingId: 'BK-' + Math.floor(100000 + Math.random() * 900000), refId: await nextRefId(), repeatOf: repeatOf || undefined,
    branchCode: branch.branchCode, gloId: req.user.id, valuerSysId: v.sysId, agencyId: v.agencyId,
    lan: String(lan || '').trim(), distanceKm: Math.round(km(bLat, bLng, v.lat, v.lng) * 100) / 100,
    pickedRank: rank || null, nearestValuerSysId: avail[0] && avail[0].v.sysId, nearestDistanceKm: avail[0] && Math.round(avail[0].distanceKm * 100) / 100
  });
  v.status = 'engaged'; await v.save();
  await notify([`valuer:${v.sysId}`, v.agencyId && `agency:${v.agencyId}`, 'ho'], 'requested', 'New valuation request',
    `${branch.bankName || DEMO_BANK}, ${branch.branchName}: ${tag(booking)}, ${booking.distanceKm} km away. Requested by ${req.user.name}.`, booking.bookingId);
  await notify([`glo:${req.user.id}`], 'sent', 'Request sent', `${tag(booking)} sent to ${v.name}. Waiting for them to accept.`, booking.bookingId);
  res.status(201).json(booking);
}));

async function loadForValuer(req) {
  const b = await Booking.findOne({ bookingId: req.params.id });
  if (!b) throw new HttpError(404, 'Booking not found.');
  if (b.valuerSysId !== req.user.id) throw new HttpError(403, 'This booking is not assigned to you.');
  return b;
}
async function loadForGlo(req) {
  const b = await Booking.findOne({ bookingId: req.params.id, branchCode: req.user.branchCode });
  if (!b) throw new HttpError(404, 'Booking not found.');
  return b;
}
app.post('/api/bookings/:id/accept', auth('valuer'), wrap(async (req, res) => {
  const b = await loadForValuer(req);
  if (b.status !== 'requested') return res.status(400).json({ message: 'This request is no longer open.' });
  const v = await Valuer.findOne({ sysId: b.valuerSysId });
  b.status = 'accepted'; b.respondedAt = b.acceptedAt = new Date(); b.etaMins = Number(req.body.etaMins) || null;
  b.startLat = v.lat; b.startLng = v.lng; b.trackingMode = req.body.trackingMode === 'gps' ? 'gps' : 'simulated';
  await b.save();
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'accepted', 'Valuer accepted',
    `${req.user.name} accepted ${tag(b)}${b.etaMins ? `, arriving in about ${b.etaMins} min` : ''}. Track them live on the map.`, b.bookingId);
  res.json(b);
}));
app.post('/api/bookings/:id/reject', auth('valuer'), wrap(async (req, res) => {
  const b = await loadForValuer(req);
  if (b.status !== 'requested') return res.status(400).json({ message: 'This request is no longer open.' });
  b.status = 'rejected'; b.respondedAt = new Date(); await b.save();
  const v = await Valuer.findOneAndUpdate({ sysId: b.valuerSysId }, { $inc: { rejectionsCount: 1 }, status: 'available' }, { new: true });
  if (v.rejectionsCount >= 3) await Valuer.updateOne({ sysId: v.sysId }, { $addToSet: { blacklistedBranchCodes: b.branchCode } });
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'rejected', 'Valuer declined',
    `${req.user.name} declined ${tag(b)}. Please book another valuer.`, b.bookingId);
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
  const net = Math.round((gross - stone) * 1000) / 1000;
  Object.assign(b, { status: 'valued', valuationAmount: amount, itemCount: items, grossWeightG: gross, stoneWeightG: stone, netWeightG: net, karat, valuedAt: new Date() });
  await b.save();
  await Valuer.updateOne({ sysId: b.valuerSysId }, { status: 'available' });
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'completed', 'Valuation submitted',
    `${req.user.name} valued ${tag(b)}: ${items} item${items === 1 ? '' : 's'}, net ${net} g${karat ? `, ${karat} karat` : ''}. Valuation ${inr(amount)}. Please close the case and rate the valuer.`, b.bookingId);
  res.json(b);
}));
// GLO closes the case: disbursed (with loan amount) or customer not interested. LAN is required here.
app.post('/api/bookings/:id/close', auth('glo'), wrap(async (req, res) => {
  const b = await loadForGlo(req);
  if (b.status !== 'valued') throw new HttpError(400, 'Only a valued case can be closed.');
  const outcome = req.body.outcome === 'not_interested' ? 'not_interested' : 'disbursed';
  const lan = String(req.body.lan || b.lan || '').trim();
  if (!lan) throw new HttpError(400, 'Enter the loan account or application number (LAN) to close the case.');
  const loanAmount = outcome === 'disbursed' ? num(req.body.loanAmount) : null;
  if (outcome === 'disbursed' && !(loanAmount > 0)) throw new HttpError(400, 'Enter the disbursed loan amount.');
  const s = await getSettings();
  const agency = b.agencyId ? await Agency.findOne({ agencyId: b.agencyId }) : null;
  const fee = computeFee(agency ? agency.payout : s.independentPayout, outcome, loanAmount);
  Object.assign(b, { status: outcome === 'disbursed' ? 'closed_disbursed' : 'closed_not_interested', lan, loanAmount, fee, closedAt: new Date() });
  await b.save();
  await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'closed', 'Case closed',
    `${req.user.name} closed ${tag(b)}: ${outcome === 'disbursed' ? `loan of ${inr(loanAmount)} disbursed` : 'customer not interested'}. Fee ${inr(fee)}.`, b.bookingId);
  res.json(b);
}));
app.post('/api/bookings/:id/rate', auth('glo'), wrap(async (req, res) => {
  const b = await loadForGlo(req);
  if (!['valued', 'closed_disbursed', 'closed_not_interested', 'completed'].includes(b.status)) return res.status(400).json({ message: 'You can rate only after the valuation is done.' });
  const rating = Math.round(Number(req.body.rating));
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ message: 'Rating must be 1 to 5 stars.' });
  b.rating = rating; b.ratingComment = req.body.comment || ''; b.ratedAt = new Date(); await b.save();
  await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'rated', 'New rating',
    `${req.user.name} rated ${tag(b)} ${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}${b.ratingComment ? ': "' + b.ratingComment + '"' : ''}`, b.bookingId);
  res.json(b);
}));

// ---------- Live tracking ----------
async function loadBookingForViewer(req) {
  const b = await Booking.findOne({ bookingId: req.params.id });
  if (!b) throw new HttpError(404, 'Booking not found.');
  const u = req.user;
  const allowed = u.role === 'ho' || (u.role === 'glo' && b.branchCode === u.branchCode) || (u.role === 'valuer' && b.valuerSysId === u.id) || (u.role === 'agency' && b.agencyId === u.id);
  if (!allowed) throw new HttpError(403, 'You cannot view this booking.');
  return b;
}
app.get('/api/bookings/:id/track', auth(), wrap(async (req, res) => {
  const b = await loadBookingForViewer(req);
  const [v, branch] = await Promise.all([Valuer.findOne({ sysId: b.valuerSysId }), Branch.findOne({ branchCode: b.branchCode })]);
  const pos = currentPosition(b, v, branch);
  const [bLng, bLat] = branch.location.coordinates;
  const distM = Math.round(km(pos.lat, pos.lng, bLat, bLng) * 1000);
  const remainingMins = b.status === 'accepted' && b.etaMins ? Math.max(0, Math.round(b.etaMins * (1 - pos.progress))) : null;
  res.json({ status: b.status, valuer: { name: v.name, sysId: v.sysId, ...pos }, start: { lat: b.startLat, lng: b.startLng },
    branch: { name: branch.branchName, lat: bLat, lng: bLng, radiusM: Number(branch.geofenceRadiusThreshold) || 50 },
    distanceM: distM, insideGeofence: distM <= Math.max(Number(branch.geofenceRadiusThreshold) || 50, 100), remainingMins, trackingMode: b.trackingMode });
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
  if (b.status !== 'accepted') return res.status(400).json({ message: 'Check-in is only possible while you are on the way to the branch.' });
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
    await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'face_failed', 'Face verification failed',
      `Check-in for ${tag(b)}: the face did not match ${v.name}'s registered photo (match ${score}%). Attempt ${b.faceAttempts}.`, b.bookingId);
    return res.status(400).json({ message: `Face did not match your registered photo (match ${score}%). Please try again.` });
  }
  b.status = 'arrived'; b.arrivedAt = new Date(); b.checkinPhoto = req.body.photo; b.checkinDistanceM = distM; await b.save();
  await notify([`glo:${b.gloId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'arrived', 'Valuer arrived and verified',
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
  await notify([`valuer:${b.valuerSysId}`, b.agencyId && `agency:${b.agencyId}`, 'ho'], 'started', 'Check-in confirmed',
    `${req.user.name} confirmed the check-in for ${tag(b)}. Valuation in progress.`, b.bookingId);
  res.json(b);
}));

// ---------- Valuer availability ----------
app.post('/api/valuers/me/status', auth('valuer'), wrap(async (req, res) => {
  const status = req.body.status === 'offline' ? 'offline' : 'available';
  const v = await Valuer.findOne({ sysId: req.user.id });
  if (v.status === 'engaged') return res.status(400).json({ message: 'Finish your current valuation first.' });
  v.status = status; await v.save();
  res.json(strip(v));
}));
app.get('/api/valuers/me', auth('valuer'), wrap(async (req, res) => res.json(strip(await Valuer.findOne({ sysId: req.user.id })))));

// ---------- Ratings summary ----------
const DONE = ['valued', 'closed_disbursed', 'closed_not_interested', 'completed'];
app.get('/api/ratings', auth(), wrap(async (req, res) => {
  const match = { rating: { $gte: 1 } };
  if (req.user.role === 'agency') match.agencyId = req.user.id;
  const rows = await Booking.aggregate([{ $match: match }, { $group: { _id: '$valuerSysId', avg: { $avg: '$rating' }, n: { $sum: 1 } } }]);
  const valuers = await Valuer.find(req.user.role === 'agency' ? { agencyId: req.user.id } : {});
  const done = await Booking.aggregate([{ $match: { status: { $in: DONE } } }, { $group: { _id: '$valuerSysId', n: { $sum: 1 } } }]);
  const map = Object.fromEntries(rows.map(r => [r._id, r]));
  const doneMap = Object.fromEntries(done.map(r => [r._id, r.n]));
  res.json(valuers.filter(v => req.user.role === 'ho' || req.user.role === 'agency' || bookable(v)).map(v => ({ sysId: v.sysId, name: v.name, agencyId: v.agencyId, avgRating: map[v.sysId] ? map[v.sysId].avg : null, ratingCount: map[v.sysId] ? map[v.sysId].n : 0, completed: doneMap[v.sysId] || 0, rejectionsCount: v.rejectionsCount }))
    .sort((a, b) => (b.avgRating || 0) - (a.avgRating || 0) || b.ratingCount - a.ratingCount));
}));

// ---------- Risk & compliance ----------
app.get('/api/risk', auth('ho'), wrap(async (req, res) => {
  const s = await getSettings();
  const from = req.query.from ? new Date(req.query.from) : null, to = req.query.to ? new Date(req.query.to) : null;
  const q = { status: { $ne: 'rejected' } };
  if (from || to) q.requestedAt = Object.assign({}, from ? { $gte: from } : {}, to ? { $lt: to } : {});
  const rows = await Booking.find(q).select('bookingId refId lan branchCode gloId valuerSysId pickedRank nearestValuerSysId nearestDistanceKm distanceKm requestedAt').lean();
  const byBranch = {};
  rows.forEach(b => { const x = byBranch[b.branchCode] = byBranch[b.branchCode] || { total: 0, valuers: {} }; x.total++; x.valuers[b.valuerSysId] = (x.valuers[b.valuerSysId] || 0) + 1; });
  const concentration = Object.entries(byBranch).map(([branchCode, x]) => ({
    branchCode, total: x.total,
    valuers: Object.entries(x.valuers).map(([sysId, n]) => ({ sysId, cases: n, sharePct: Math.round(n * 1000 / x.total) / 10 })).sort((a, b) => b.cases - a.cases)
  })).sort((a, b) => b.total - a.total);
  const skipped = rows.filter(b => b.pickedRank > 1).sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt));
  const ranked = rows.filter(b => b.pickedRank >= 1);
  res.json({ maxValuerSharePct: s.maxValuerSharePct, concentration, skipped, nearestPickedPct: ranked.length ? Math.round(ranked.filter(b => b.pickedRank === 1).length * 100 / ranked.length) : null, rankedCount: ranked.length });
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
  const q = { status: { $in: ['closed_disbursed', 'closed_not_interested'] }, closedAt: { $gte: from, $lt: to } };
  if (req.user.role === 'agency') q.agencyId = req.user.id;
  const rows = await Booking.find(q).select('-checkinPhoto').sort({ closedAt: 1 }).lean();
  const summary = {};
  rows.forEach(b => {
    const k = b.agencyId || 'INDEPENDENT';
    const x = summary[k] = summary[k] || { agencyId: b.agencyId || null, cases: 0, disbursed: 0, notInterested: 0, loanTotal: 0, feeTotal: 0 };
    x.cases++; if (b.status === 'closed_disbursed') { x.disbursed++; x.loanTotal += b.loanAmount || 0; } else x.notInterested++;
    x.feeTotal += b.fee || 0;
  });
  res.json({ from, to, rows, summary: Object.values(summary) });
}));

// ---------- Notifications (popups) ----------
app.get('/api/events', auth(), wrap(async (req, res) => {
  const u = req.user;
  const key = u.role === 'ho' ? 'ho' : `${u.role}:${u.id}`;
  const after = req.query.after ? new Date(req.query.after) : new Date(Date.now() - 60 * 1000);
  res.json(await EventLog.find({ audience: key, createdAt: { $gt: after } }).sort({ createdAt: 1 }).limit(50));
}));

// ---------- Demo data reset (HO only) ----------
const CITY = 'Bengaluru';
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

async function seedDemo() {
  await Promise.all([Branch, GloUser, Agency, Valuer, HoUser, Booking, EventLog, Settings].map(m => m.deleteMany({})));
  await getSettings();
  const pw = () => hashPassword(DEFAULT_PASSWORD);
  await HoUser.create({ userId: 'HO001', fullName: 'Head Office Admin', passwordHash: pw() });
  await Branch.insertMany(DEMO_BRANCHES.map(([code, area, lat, lng]) => ({
    branchCode: code, branchName: `${area} Branch`, bankName: DEMO_BANK, locality: `${area}, ${CITY}`, city: CITY,
    location: { type: 'Point', coordinates: [lng, lat] }, geofenceRadiusThreshold: '50', operatingHoursWindow: '09:30 AM - 04:30 PM'
  })));
  const glos = [];
  DEMO_BRANCHES.forEach(([code], i) => [0, 1].forEach(j => {
    const n = i * 2 + j;
    glos.push({ employeeId: `GLO${101 + n}`, fullName: GLO_NAMES[n], contactMobile: `+91 98450 ${String(10001 + n)}`, roleDesignation: j === 0 ? 'Primary GLO' : 'Backup GLO', allocatedBranchCode: code, passwordHash: pw() });
  }));
  await GloUser.insertMany(glos);
  await Agency.insertMany(AGENCIES.map(([id, name, officer, payout], i) => ({
    agencyId: id, agencyName: name, officerName: officer, contactMobile: `+91 99000 2000${i + 1}`, gstin: `29ABCDE${1000 + i}F1Z${i + 1}`, pan: `ABCDE${1000 + i}F`,
    address: `${['MG Road', 'Jayanagar 4th Block', 'Rajajinagar'][i]}, ${CITY}`, cities: [CITY], payout, passwordHash: pw()
  })));
  // 15 agency valuers + 5 independent, spread around the branches (0.5 to 6 km away)
  const valuers = VALUER_NAMES.map((name, i) => {
    const [, , lat, lng] = DEMO_BRANCHES[i % 5];
    const angle = (i * 137) % 360 * Math.PI / 180, dist = 0.005 + (i % 7) * 0.008;
    return {
      sysId: `VAL${String(i + 1).padStart(3, '0')}`, name, contactMobile: `+91 97400 ${String(30001 + i)}`, cities: [CITY],
      lat: Math.round((lat + dist * Math.cos(angle)) * 10000) / 10000, lng: Math.round((lng + dist * Math.sin(angle)) * 10000) / 10000,
      agencyId: i < 15 ? AGENCIES[Math.floor(i / 5)][0] : null, status: 'available', approval: 'approved', active: true, addedBy: 'ho:HO001', passwordHash: pw()
    };
  });
  await Valuer.insertMany(valuers);
  return { branches: 5, glos: glos.length, agencies: AGENCIES.length, valuers: valuers.length, password: DEFAULT_PASSWORD };
}

app.post('/api/admin/reset-demo', auth('ho'), wrap(async (req, res) => res.json(await seedDemo())));

// One-time bootstrap and data upgrades
async function upgradeData() {
  if (!(await HoUser.countDocuments())) { console.log('No HO user found, seeding demo data.'); console.log(await seedDemo()); }
  await getSettings();
  await Branch.updateMany({ $or: [{ bankName: 'BMV Demo Bank' }, { bankName: { $exists: false } }, { bankName: null }] }, { bankName: DEMO_BANK });
  await Valuer.updateMany({ approval: { $exists: false } }, { approval: 'approved' });
  await Valuer.updateMany({ active: { $exists: false } }, { active: true });
  // v4/v5 "completed" = valuer submitted the valuation; the GLO now closes the case separately
  const legacy = await Booking.find({ status: 'completed' });
  for (const b of legacy) { b.status = 'valued'; b.valuedAt = b.valuedAt || b.completedAt; await b.save(); }
  if (legacy.length) console.log(`Moved ${legacy.length} completed bookings to "valued" (awaiting closure).`);
  for (const [id, , , payout] of AGENCIES) await Agency.updateOne({ agencyId: id, 'payout.disbursedPerCase': { $exists: false }, 'payout.percent': { $exists: false } }, { payout });
  const missing = await Booking.find({ $or: [{ refId: { $exists: false } }, { refId: null }] }).sort({ requestedAt: 1 });
  for (const b of missing) { b.refId = await nextRefId(b.requestedAt || b.timestamp || new Date()); await b.save(); }
}
mongoose.connection.once('open', () => upgradeData().catch(e => console.error('Data upgrade failed:', e.message)));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`BookMyValuer running on port ${PORT}`));
