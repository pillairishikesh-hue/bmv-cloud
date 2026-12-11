# BMV Valuer: Android app

The valuer app is a thin Android shell around the BookMyValuer web app. It opens
https://bmv-cloud.onrender.com in valuer mode and adds what a browser can't do:

- **Request alerts with the app closed** (Firebase push notifications, on a high-priority "New requests" channel).
- **Live location with the screen off** while driving to the branch (a foreground service with a "Sharing your location" notice; stops at check-in or log-out).
- **Camera** for face registration and check-in.
- The valuer stays logged in.

The screens come from the server, so changes to the web app reach valuers without a new APK.
A new APK is needed only when this folder changes.

## Getting the APK

GitHub builds it on every change to this folder (workflow `.github/workflows/valuer-app.yml`),
or by hand: **Actions → Valuer Android app → Run workflow**. The build takes about 10 minutes and the APK is published at:

https://github.com/pillairishikesh-hue/bmv-cloud/releases/download/valuer-app/bmv-valuer.apk

The same link is on the BookMyValuer login page ("Valuers: get the Android app").

## Installing on a phone (no Play Store needed)

1. Open the link on the phone and download `bmv-valuer.apk`.
2. Open the downloaded file. Android asks to allow installs from Chrome (or WhatsApp, Drive…): tap **Settings → Allow from this source**, then go back and tap **Install**.
3. If Play Protect says the app is unknown, tap **More details → Install anyway**.
4. Open **BMV Valuer**, log in with the valuer ID and password, and allow **notifications**, **camera** and **location** when asked.
   For location, choose **While using the app**; the app shows a notice while it shares location in the background.
5. Phones from Xiaomi, Oppo, Vivo, Realme and Samsung may stop background apps to save battery: in the app's settings set **Battery → No restrictions** (or "Allow background activity").

Updating: when a newer version is out, the app shows "A new version is available" with a Download button. Install it over the old one; the valuer stays logged in.

## One-time setup (owner)

### 1. Signing key (keeps updates installable)

Without it, builds are signed with a test key saved in the build cache. That works for a pilot, but if the cache is cleared, valuers must uninstall before installing the next build.

Add two repository secrets under **Settings → Secrets and variables → Actions → New repository secret**:

| Name | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the text of `bmv-valuer-keystore.base64.txt` |
| `ANDROID_KEYSTORE_PASSWORD` | the password in `bmv-valuer-keystore-password.txt` |

Keep the keystore file and password somewhere safe outside GitHub too. The Play Store will need the same key later.
Changing the key means every valuer has to uninstall and reinstall.

### 2. Push alerts (Firebase, free)

1. Go to https://console.firebase.google.com → **Create a project** → name it `BookMyValuer` (Google Analytics not needed).
2. In the project, **Add app → Android**. Package name: `in.bookmyvaluer.valuer`, nickname `BMV Valuer`. Register, then **Download google-services.json**. Skip the remaining steps.
3. In GitHub, add a repository secret `GOOGLE_SERVICES_JSON` and paste the whole contents of `google-services.json`.
4. In Firebase, **Project settings → Service accounts → Generate new private key**. A JSON file downloads.
5. In Render, open the `bmv-cloud` service → **Environment → Add environment variable**: key `FIREBASE_SERVICE_ACCOUNT`, value = the whole contents of that JSON file. Save (the server restarts).
6. Run the workflow again (Actions → Valuer Android app → Run workflow) and install the new APK.

The service-account file is a password for sending notifications: never commit it to the repository or share it in chat.

### 3. Keep the server awake

Render's free plan sleeps after 15 minutes without visitors, so the first alert after a quiet spell can be late and the app can take up to a minute to open.
Before valuers depend on it, move the service to a paid instance.

## Building on your own computer (optional)

Needs Node 24, JDK 21 and Android Studio.

```
cd valuer-app
npm ci
node scripts/prepare-android.mjs      # writes android/
cd android && ./gradlew assembleDebug  # APK in android/app/build/outputs/apk/debug/
```

Or open `valuer-app/android` in Android Studio and press Run with a phone connected.

## Files

| File | What it is |
|---|---|
| `capacitor.config.json` | app ID `in.bookmyvaluer.valuer`, name, and the address it opens |
| `scripts/prepare-android.mjs` | makes the Android project: permissions, version, signing, icons, splash |
| `icon.svg` | app icon (drawn into all icon and splash sizes by the script) |
| `www/offline.html` | shown when the server can't be reached |
| `package.json` | Capacitor 9 and the push, app and background-location plugins |
