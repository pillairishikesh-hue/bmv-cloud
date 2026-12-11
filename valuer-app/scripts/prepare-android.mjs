// Builds the Android project for the BMV Valuer app from this folder.
// Run in GitHub Actions (see .github/workflows/valuer-app.yml) or locally: npm ci && node scripts/prepare-android.mjs
// Environment:
//   APP_BUILD             build number (GitHub run number); the version becomes 1.0.<APP_BUILD>
//   GOOGLE_SERVICES_JSON  contents of google-services.json from Firebase (optional; without it, push alerts are off)
//   SERVER_URL            web app address (default https://bmv-cloud.onrender.com)
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { Resvg } from '@resvg/resvg-js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(root);
const build = Math.max(1, parseInt(process.env.APP_BUILD || '1', 10));
const version = `1.0.${build}`;
const services = (process.env.GOOGLE_SERVICES_JSON || '').trim();
const push = services.length > 0;
const server = (process.env.SERVER_URL || 'https://bmv-cloud.onrender.com').replace(/\/$/, '');
const appUrl = `${server}/?app=valuer&v=${version}${push ? '&push=1' : ''}`;
const BG = '#020617';
const log = m => console.log('• ' + m);

// 1. Capacitor settings: the app opens the live web app in valuer mode
const cfg = JSON.parse(fs.readFileSync('capacitor.config.json', 'utf8'));
cfg.server.url = appUrl;
cfg.server.allowNavigation = [new URL(server).host];
cfg.backgroundColor = BG;
cfg.android = { ...(cfg.android || {}), useLegacyBridge: true }; // keeps background location flowing beyond 5 minutes
fs.writeFileSync('capacitor.config.json', JSON.stringify(cfg, null, 2) + '\n');
for (const f of ['www/index.html', 'www/offline.html']) {
  let h = fs.readFileSync(f, 'utf8').replace(/https:\/\/bmv-cloud\.onrender\.com\/\?app=valuer/g, appUrl);
  if (f.endsWith('offline.html') && !h.includes('window.BMV_URL')) h = h.replace('<style>', `<script>window.BMV_URL = ${JSON.stringify(appUrl)};</script>\n<style>`);
  fs.writeFileSync(f, h);
}
log(`version ${version} (${build}), opens ${appUrl}`);

// 2. Android project
const cap = 'node node_modules/@capacitor/cli/bin/capacitor';
if (!fs.existsSync('android')) execSync(`${cap} add android`, { stdio: 'inherit' });
execSync(`${cap} sync android`, { stdio: 'inherit' });
const res = 'android/app/src/main/res';

// 3. Firebase (push alerts)
if (push) { JSON.parse(services); fs.writeFileSync('android/app/google-services.json', services); log('push alerts on (google-services.json added)'); }
else log('push alerts off: no GOOGLE_SERVICES_JSON');

// 4. Permissions: camera for face check-in; location and notifications come from the plugins
const mf = 'android/app/src/main/AndroidManifest.xml';
let m = fs.readFileSync(mf, 'utf8');
for (const p of ['android.permission.CAMERA', 'android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION', 'android.permission.POST_NOTIFICATIONS', 'android.permission.VIBRATE'])
  if (!m.includes(`"${p}"`)) m = m.replace('<uses-permission android:name="android.permission.INTERNET" />', `$&\n    <uses-permission android:name="${p}" />`);
if (!m.includes('android.hardware.camera"')) m = m.replace('</manifest>', '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n</manifest>');
fs.writeFileSync(mf, m);

// 5. Version and release signing (keystore from the environment, see the workflow)
const bg = 'android/app/build.gradle';
let g = fs.readFileSync(bg, 'utf8');
g = g.replace(/versionCode \d+/, `versionCode ${build}`).replace(/versionName "[^"]*"/, `versionName "${version}"`);
if (!g.includes('signingConfigs')) {
  g = g.replace(/\n    buildTypes \{\n        release \{\n/, `
    signingConfigs {
        release {
            if (System.getenv('BMV_KEYSTORE')) {
                storeFile file(System.getenv('BMV_KEYSTORE'))
                storePassword System.getenv('BMV_KEYSTORE_PASSWORD')
                keyAlias System.getenv('BMV_KEY_ALIAS') ?: 'bmv'
                keyPassword System.getenv('BMV_KEY_PASSWORD') ?: System.getenv('BMV_KEYSTORE_PASSWORD')
            }
        }
    }
    buildTypes {
        release {
            if (System.getenv('BMV_KEYSTORE')) { signingConfig signingConfigs.release }
`);
  if (!g.includes('signingConfig signingConfigs.release')) throw new Error('Could not add release signing to build.gradle');
}
fs.writeFileSync(bg, g);

// 6. Names, colours and the location notice channel
const strings = `${res}/values/strings.xml`;
let st = fs.readFileSync(strings, 'utf8');
if (!st.includes('capacitor_background_geolocation_notification_channel_name'))
  st = st.replace('</resources>', '    <string name="capacitor_background_geolocation_notification_channel_name">Location sharing</string>\n</resources>');
fs.writeFileSync(strings, st);
fs.writeFileSync(`${res}/values/ic_launcher_background.xml`, `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#0F172A</color>\n</resources>\n`);
const styles = `${res}/values/styles.xml`;
let sy = fs.readFileSync(styles, 'utf8');
if (!sy.includes('windowSplashScreenBackground'))
  sy = sy.replace('<item name="android:background">@drawable/splash</item>', `<item name="android:background">@drawable/splash</item>\n        <item name="windowSplashScreenBackground">${BG}</item>`);
fs.writeFileSync(styles, sy);

// 7. Icons and splash screens drawn from icon.svg
const iconSvg = fs.readFileSync('icon.svg', 'utf8');
const inner = iconSvg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
const png = (svg, w) => new Resvg(svg, { fitTo: { mode: 'width', value: w } }).render().asPng();
const sizes = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
for (const [d, s] of Object.entries(sizes)) {
  const dir = `${res}/mipmap-${d}`;
  // legacy square icon: rounded dark tile with the coin enlarged to fill it
  fs.writeFileSync(`${dir}/ic_launcher.png`, png(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108"><rect x="4" y="4" width="100" height="100" rx="22" fill="#0F172A"/><g transform="translate(54 54) scale(1.35) translate(-54 -54)">${inner}</g></svg>`, s));
  fs.writeFileSync(`${dir}/ic_launcher_round.png`, png(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108"><circle cx="54" cy="54" r="52" fill="#0F172A"/><g transform="translate(54 54) scale(1.35) translate(-54 -54)">${inner}</g></svg>`, s));
  fs.writeFileSync(`${dir}/ic_launcher_foreground.png`, png(iconSvg, Math.round(s * 108 / 48)));
}
const splashes = execSync(`find ${res} -name splash.png`).toString().trim().split('\n').filter(Boolean);
for (const f of splashes) {
  const buf = fs.readFileSync(f), w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), s = Math.round(Math.min(w, h) * 0.45);
  fs.writeFileSync(f, png(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${BG}"/><svg x="${(w - s) / 2}" y="${(h - s) / 2}" width="${s}" height="${s}" viewBox="0 0 108 108">${inner}</svg></svg>`, w));
}
log(`icons and ${splashes.length} splash screens drawn`);

// 8. Hand the version to the next workflow steps
if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `APP_VERSION=${version}\nAPP_PUSH=${push ? 'on' : 'off'}\n`);
log('Android project ready in android/');
