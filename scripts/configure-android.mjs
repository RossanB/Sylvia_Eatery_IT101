import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const androidRoot = path.join(root, "android");
const versionCode = process.env.SYLVIA_ANDROID_VERSION_CODE ?? "1";
const versionName = process.env.SYLVIA_ANDROID_VERSION_NAME ?? "0.1.1-feasibility";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";

if (!existsSync(androidRoot)) {
  throw new Error("The Capacitor Android project is missing.");
}

function write(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents, "utf8");
}

if (sdk) {
  const escaped = sdk.replace(/\\/g, "\\\\");
  write(path.join(androidRoot, "local.properties"), `sdk.dir=${escaped}\n`);
}

write(
  path.join(androidRoot, "app", "src", "main", "res", "xml", "backup_rules.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
    <exclude domain="root" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="sharedpref" path="cap_sec.xml" />
    <exclude domain="file" path="." />
    <exclude domain="external" path="." />
</full-backup-content>
`,
);

write(
  path.join(androidRoot, "app", "src", "main", "res", "xml", "data_extraction_rules.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="root" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="sharedpref" path="cap_sec.xml" />
        <exclude domain="file" path="." />
        <exclude domain="external" path="." />
    </cloud-backup>
    <device-transfer>
        <exclude domain="root" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="sharedpref" path="cap_sec.xml" />
        <exclude domain="file" path="." />
        <exclude domain="external" path="." />
    </device-transfer>
</data-extraction-rules>
`,
);

write(
  path.join(androidRoot, "app", "src", "debug", "res", "xml", "network_security_config.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
`,
);

const manifestPath = path.join(androidRoot, "app", "src", "main", "AndroidManifest.xml");
let manifest = readFileSync(manifestPath, "utf8");
if (!manifest.includes("xmlns:tools=")) {
  manifest = manifest.replace("<manifest ", '<manifest xmlns:tools="http://schemas.android.com/tools" ');
}
if (!manifest.includes("android.permission.USE_BIOMETRIC")) {
  manifest = manifest.replace(
    "</manifest>",
    '    <uses-permission android:name="android.permission.USE_BIOMETRIC" tools:node="remove" />\n    <uses-permission android:name="android.permission.USE_FINGERPRINT" tools:node="remove" />\n</manifest>',
  );
}
manifest = manifest.replace(/android:allowBackup="[^"]*"/, 'android:allowBackup="false"');
if (!manifest.includes("android:allowBackup=")) {
  manifest = manifest.replace("<application", '<application\n        android:allowBackup="false"');
}
if (!manifest.includes("android:fullBackupContent=")) {
  manifest = manifest.replace("<application", '<application\n        android:fullBackupContent="@xml/backup_rules"');
} else {
  manifest = manifest.replace(/android:fullBackupContent="[^"]*"/, 'android:fullBackupContent="@xml/backup_rules"');
}
if (!manifest.includes("android:dataExtractionRules=")) {
  manifest = manifest.replace("<application", '<application\n        android:dataExtractionRules="@xml/data_extraction_rules"');
} else {
  manifest = manifest.replace(/android:dataExtractionRules="[^"]*"/, 'android:dataExtractionRules="@xml/data_extraction_rules"');
}
manifest = manifest.replace(/\sandroid:usesCleartextTraffic="true"/g, "");
if (!manifest.includes("android:windowSoftInputMode=")) {
  manifest = manifest.replace('android:launchMode="singleTask"', 'android:launchMode="singleTask"\n            android:windowSoftInputMode="adjustResize"');
} else {
  manifest = manifest.replace(/android:windowSoftInputMode="[^"]*"/, 'android:windowSoftInputMode="adjustResize"');
}
write(manifestPath, manifest);

const debugManifestDir = path.join(androidRoot, "app", "src", "debug");
mkdirSync(debugManifestDir, { recursive: true });
write(
  path.join(debugManifestDir, "AndroidManifest.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application
        android:networkSecurityConfig="@xml/network_security_config"
        android:usesCleartextTraffic="false" />
</manifest>
`,
);

const variablesPath = path.join(androidRoot, "variables.gradle");
let variables = readFileSync(variablesPath, "utf8");
variables = variables.replace(/minSdkVersion\s*=\s*\d+/, "minSdkVersion = 26");
variables = variables.replace(/compileSdkVersion\s*=\s*\d+/, "compileSdkVersion = 36");
variables = variables.replace(/targetSdkVersion\s*=\s*\d+/, "targetSdkVersion = 36");
write(variablesPath, variables);

const gradlePath = path.join(androidRoot, "app", "build.gradle");
let gradle = readFileSync(gradlePath, "utf8");
gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`);
if (!gradle.includes("namespace")) {
  gradle = gradle.replace("android {", 'android {\n    namespace "ph.sylvias.eatery.feasibility"');
}
write(gradlePath, gradle);

const stringsPath = path.join(androidRoot, "app", "src", "main", "res", "values", "strings.xml");
if (existsSync(stringsPath)) {
  let strings = readFileSync(stringsPath, "utf8");
  strings = strings.replace(/<string name="app_name">[^<]*<\/string>/, '<string name="app_name">Sylvia Feasibility</string>');
  strings = strings.replace(/<string name="title_activity_main">[^<]*<\/string>/, '<string name="title_activity_main">Sylvia Feasibility</string>');
  strings = strings.replace(/<string name="package_name">[^<]*<\/string>/, '<string name="package_name">ph.sylvias.eatery.feasibility</string>');
  strings = strings.replace(/<string name="custom_url_scheme">[^<]*<\/string>/, '<string name="custom_url_scheme">ph.sylvias.eatery.feasibility</string>');
  write(stringsPath, strings);
}

console.log(`Configured Android feasibility ${versionName} (${versionCode}).`);
