# NIRAPAD native apps (Android and iOS)

## Build status

- Android: source, Gradle wrapper, and two installable debug APK variants were built locally:
  - Field: `native/android/app/build/outputs/apk/field/debug/app-field-debug.apk`
  - Citizen: `native/android/app/build/outputs/apk/citizen/debug/app-citizen-debug.apk`
  - Field application ID: `in.nirapad.field`; Citizen application ID: `in.nirapad.citizen`.
  - Operations is restricted to the Field app's `/control-room/` route and remains server-gated.
  - Both APKs use the placeholder app host until `-PappHost=<real-domain>` is supplied and release signing is configured.
- iOS: separate SwiftUI source entry views for Citizen and Field are present; restricted Operations is included only
  in the Field entry view. Set `NIRAPADAppFlavor=field` or `citizen` in the target's `Info.plist`.
  Xcode is not available in this Linux environment, so `.ipa` binaries cannot be signed or compiled here.

Both apps are thin shells around the live NIRAPAD site. They do not copy the site's code, so a change to the site
reaches installed apps at once, with no store update. Only the shell itself (icon, app id, permissions) needs a new
store release.

- **Android** (`android/`): a Trusted Web Activity. The site opens full screen in Chrome, and Chrome checks that the
  app belongs to the site through Digital Asset Links (`/.well-known/assetlinks.json`). Passkeys work through Chrome.
- **iOS** (`ios/NIRAPAD/`): a SwiftUI app with a WKWebView. Navigation is limited to HTTPS on the NIRAPAD host and to
  the in-app paths. Other links, mail, and links that ask for a new window outside the app open in Safari. Passkeys
  work through Associated Domains (`/.well-known/apple-app-site-association`).

The apps share the in-app paths `/citizen`, `/field`, `/control-room`, `/login`, `/shared`, `/api`. The Android manifest
and `AppConfig.swift` must agree. `tests/native-shell.test.js` fails if they do not.

## 1. Set the site and the app identifiers on the server

| Variable | Example | Used for |
|---|---|---|
| `NIRAPAD_ANDROID_FIELD_PACKAGE` | `in.nirapad.field` | Field Android package name |
| `NIRAPAD_ANDROID_CITIZEN_PACKAGE` | `in.nirapad.citizen` | Citizen Android package name |
| `NIRAPAD_ANDROID_PACKAGE` | `in.nirapad.field` | Legacy single-package override; kept for compatibility |
| `NIRAPAD_ANDROID_SHA256` | `AA:BB:...` (32 pairs, comma-separated for several keys) | Signing certificate(s) (see step 2.4) |
| `NIRAPAD_IOS_APP_ID` | `ABCDE12345.in.nirapad.app` | Legacy single iOS app ID |
| `NIRAPAD_IOS_FIELD_APP_ID` | `ABCDE12345.in.nirapad.field` | Field iOS bundle app ID |
| `NIRAPAD_IOS_CITIZEN_APP_ID` | `ABCDE12345.in.nirapad.citizen` | Citizen iOS bundle app ID |

After deploying, check:
- `https://<host>/.well-known/assetlinks.json` returns JSON listing the package and fingerprint.
- `https://<host>/.well-known/apple-app-site-association` returns JSON listing the app id.

The server returns 404 for either file unless its settings are present and well formed.

## 2. Android

Requirements: JDK 17 and Android Studio (it includes the Android SDK), or the SDK with Gradle 8.9 or later.

Source: `app/src/main/java/in/nirapad/app/NirapadLauncherActivity.kt` (Kotlin, the launcher activity) and
`app/src/main/AndroidManifest.xml`. The start address comes from `appHost` at build time (`APP_START_URL`).
The Kotlin plugin is 2.0.21, which works with the Android Gradle plugin 8.7.3.

1. Set the site host in `android/gradle.properties`: `appHost=nirapad.example.gov.in` (bare domain, no `https://`,
   no slash). The build stops with a clear message if the value is still the placeholder or is not a bare domain.
2. Generate the Gradle wrapper once, from the `android/` folder: `gradle wrapper --gradle-version 8.10.2`. This
   creates `gradlew`, `gradlew.bat` and the wrapper jar, which are not stored in the repository. Commit them.
3. Replace the placeholder icon in `app/src/main/res/drawable/ic_launcher.xml` with the NIRAPAD artwork.
4. Release build, for CI or the command line:
   ```
   export NIRAPAD_KEYSTORE=/secure/path/nirapad-upload.jks
   export NIRAPAD_KEYSTORE_PASSWORD=...   NIRAPAD_KEY_ALIAS=...   NIRAPAD_KEY_PASSWORD=...
   ./gradlew bundleRelease
   ```
   Without `NIRAPAD_KEYSTORE`, the bundle is unsigned. Sign it with Android Studio's **Generate Signed Bundle** wizard
   instead. Keep the keystore and its passwords safe: they cannot be recovered. Never commit them.
5. In Google Play Console, open **Setup > App integrity > App signing** and copy the **App signing key certificate**
   SHA-256 into `NIRAPAD_ANDROID_SHA256` (section 1). Without it the app opens in a browser tab, not full screen.

## 3. iOS

Requirements: a Mac with Xcode 16 or later and an Apple Developer Program membership.

1. In Xcode, create an iOS App project named `NIRAPAD` (SwiftUI). Add every file in `ios/NIRAPAD/` to the target,
   including `PrivacyInfo.xcprivacy`.
2. Set the bundle identifier to match `NIRAPAD_IOS_APP_ID` (the part after the Team ID).
3. Open the target's `Info.plist` as source code and copy the keys from `Info.plist.keys.xml` (everything between
   `<dict>` and `</dict>`). Set `NIRAPADHost` to the bare site domain. `AppConfig` stops the app at launch if it is
   not a bare domain.
4. Under **Signing & Capabilities**, add **Associated Domains**. Its entries come from `NIRAPAD.entitlements`, with the
   host replaced.
5. Run on a device, then archive and upload through Xcode Organizer.

Behaviour to expect: a failed connection shows a bilingual "NIRAPAD is unavailable" page with a try-again link, not a
blank screen. An external link opens in Safari.

## 4. Publishing: what you need from outside this codebase

- **Google Play:** a developer account (USD 25, one time), a store listing, a privacy policy URL and a data-safety form.
- **Apple App Store:** an Apple Developer Program membership (USD 99 a year). App Review asks how the app differs from
  the website. The app is a secure, authorised client for a government service: say so plainly.
- **Both:** public sign-in needs the government authorisation the specification requires before it goes live.

## 5. What is verified here, and what is not

Checked automatically in this repository (`npm test`, `tests/native-shell.test.js`):
- Every native XML and plist file is well formed.
- The Android and iOS in-app path lists agree.
- The Android build's host rule refuses the placeholder and accepts real domains.
- The Gradle wrapper version is one the Android Gradle plugin accepts.
- Release signing reads its secrets from the environment only, and key files are git-ignored.
- The iOS privacy manifest and export declaration are present.

Not checked in this repository, because the build environment has no Android SDK, Gradle or Xcode, and no Swift
compiler: compiling both apps, and running them. Before release, build both and run this checklist on real devices:
- Sign in with a passkey on a real Android phone and on a real iPhone.
- The Android app opens full screen, not in a browser tab (Digital Asset Links).
- Links to other sites open outside the app, on both platforms.
- A link that asks for a new window opens in the app (in-app path) or Safari (other).
- With the network off, the iOS app shows the unavailable page, and it recovers after try again.
- An update to the website shows in the app without a store release.
