// Native shells (native/): the files must agree with each other and with the rules the apps depend on. These checks run
// without an Android SDK or Xcode; compiling and signing still happen on a build machine (see native/README.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'native');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('the Android intent filters and the iOS in-app paths agree', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  // Android lists each path twice (exact and under the prefix); both name the same iOS prefix.
  const android = [...new Set([...manifest.matchAll(/android:(?:path|pathPrefix)="([^"]+)"/g)].map((m) => m[1].replace(/\/$/, '')))];
  const swift = read('ios/NIRAPAD/AppConfig.swift');
  const block = swift.match(/inAppPrefixes = \[([^\]]+)\]/)[1];
  const ios = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(android.length >= 2, 'Android declares its in-app paths');
  for (const p of android) assert.ok(ios.includes(p), `iOS must also keep ${p} in the app`);
});

test('the Android build refuses a missing or placeholder host, and the host rule accepts real domains', () => {
  const gradle = read('android/app/build.gradle.kts');
  assert.match(gradle, /checkAppHost/);
  assert.match(gradle, /tasks\.named\("preBuild"\)/, 'the check runs before every build');
  const literal = gradle.match(/Regex\("(.+?)"\)/)[1].replace(/\\\\/g, '\\');
  const rule = new RegExp(literal);
  for (const ok of ['nirapad.example.gov.in', 'app.nirapad.in']) assert.ok(rule.test(ok), `${ok} is a valid host`);
  for (const bad of ['REPLACE_WITH_NIRAPAD_HOST', 'https://nirapad.in', 'nirapad', '', 'nirapad.in/']) {
    assert.equal(rule.test(bad), false, `${JSON.stringify(bad)} is refused`);
  }
});

test('the Gradle wrapper is a version the Android Gradle plugin in use accepts (8.9 or later)', () => {
  const props = read('android/gradle/wrapper/gradle-wrapper.properties');
  const v = props.match(/gradle-(\d+)\.(\d+)(?:\.\d+)?-bin\.zip/);
  assert.ok(v, 'the wrapper names a Gradle distribution');
  const [major, minor] = [Number(v[1]), Number(v[2])];
  assert.ok(major > 8 || (major === 8 && minor >= 9), `Gradle ${major}.${minor} is too old for AGP 8.7`);
  assert.match(read('android/build.gradle.kts'), /8\.9\.1/);
});

test('release signing reads its secrets from the environment only, never from the repository', () => {
  const gradle = read('android/app/build.gradle.kts');
  assert.match(gradle, /System\.getenv\("NIRAPAD_KEYSTORE_PASSWORD"\)/);
  assert.doesNotMatch(gradle, /storePassword\s*=\s*"/, 'no password is written into the build file');
  const ignore = read('android/.gitignore');
  for (const pat of ['*.jks', '*.keystore', 'local.properties']) assert.ok(ignore.includes(pat), `${pat} is ignored by git`);
});

test('iOS privacy manifest and export declaration are present', () => {
  const privacy = read('ios/NIRAPAD/PrivacyInfo.xcprivacy');
  assert.match(privacy, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  assert.match(read('ios/NIRAPAD/Info.plist.keys.xml'), /ITSAppUsesNonExemptEncryption/);
});

test('native shells use secure browser configuration and do not permit arbitrary network or debug content', () => {
  const android = read('android/app/src/main/AndroidManifest.xml');
  assert.match(android, /android:usesCleartextTraffic="false"/);
  assert.match(android, /android:allowBackup="false"/);
  assert.match(android, /android:enableOnBackInvokedCallback="true"/);
  const androidNetwork = read('android/app/src/main/res/xml/network_security_config.xml');
  assert.match(androidNetwork, /cleartextTrafficPermitted="false"/);
  assert.doesNotMatch(androidNetwork, /certificates src="user"/);

  const ios = read('ios/NIRAPAD/WebContainer.swift');
  assert.match(ios, /javaScriptCanOpenWindowsAutomatically = false/);
  assert.match(ios, /allowsLinkPreview = false/);
  assert.match(ios, /isInspectable = false/);
  const iosKeys = read('ios/NIRAPAD/Info.plist.keys.xml');
  assert.match(iosKeys, /NSAllowsArbitraryLoadsInWebContent<\/key>\s*<false\/>/);
  assert.match(iosKeys, /NSAllowsLocalNetworking<\/key>\s*<false\/>/);
});

test('the native portfolios expose Field, Citizen and restricted Operations entry points', () => {
  const android = read('android/app/src/main/java/in/nirapad/app/NirapadNativeAppActivity.kt');
  assert.match(android, /R\.string\.field_app/);
  assert.match(android, /R\.string\.citizen_app/);
  assert.match(android, /R\.string\.operations_app/);
  const ios = read('ios/NIRAPAD/NativeAppPortfolio.swift');
  assert.match(ios, /struct NativeCitizenApp/);
  assert.match(ios, /struct NativeFieldApp/);
  assert.match(ios, /NIRAPAD Operations/);
});

test('every native XML and plist file is well formed', { skip: spawnSync('xmllint', ['--version']).status !== 0 && 'xmllint is not installed' }, () => {
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(xml|plist|xcprivacy|entitlements|webmanifest)$/.test(e.name)) files.push(p);
    }
  })(root);
  assert.ok(files.length >= 8);
  for (const f of files) {
    const r = spawnSync('xmllint', ['--noout', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${path.relative(root, f)}: ${r.stderr}`);
  }
});

test('the Android app has its launcher source, wired to the manifest and to the build-time host', () => {
  const src = read('android/app/src/main/java/in/nirapad/app/NirapadLauncherActivity.kt');
  assert.match(src, /^package `in`\.nirapad\.app$/m, 'the package matches the namespace');
  assert.match(src, /class NirapadLauncherActivity : LauncherActivity\(\)/, 'it is the Trusted Web Activity launcher');
  assert.match(src, /override fun getLaunchingUrl\(\): Uri = Uri\.parse\(BuildConfig\.APP_START_URL\)/, 'it opens the build-time start address');
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:name="\.NirapadLauncherActivity"/, 'the manifest declares this activity');
  const gradle = read('android/app/build.gradle.kts');
  assert.match(gradle, /create\("field"\)/, 'the Field APK is a product flavor');
  assert.match(gradle, /create\("citizen"\)/, 'the Citizen APK is a product flavor');
  assert.match(gradle, /applicationId = "in\.nirapad\.field"/, 'Field has a separate application ID');
  assert.match(gradle, /applicationId = "in\.nirapad\.citizen"/, 'Citizen has a separate application ID');
  assert.match(gradle, /buildFeatures \{\s*buildConfig = true/, 'build config is generated');
  assert.match(gradle, /id\("org\.jetbrains\.kotlin\.android"\)/, 'the Kotlin plugin is applied');
  assert.match(read('android/build.gradle.kts'), /org\.jetbrains\.kotlin\.android"\) version "2\.0\.21" apply false/, 'the Kotlin plugin version is declared at the root');
});
