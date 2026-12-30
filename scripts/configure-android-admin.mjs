import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const androidRoot = path.join(root, "android-admin");
const versionCode = process.env.SYLVIA_ANDROID_VERSION_CODE ?? "6";
const versionName = process.env.SYLVIA_ANDROID_VERSION_NAME ?? "0.4.0-admin";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";

if (!existsSync(androidRoot)) {
  throw new Error("The operational Capacitor Android project is missing.");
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

write(
  path.join(androidRoot, "app", "src", "main", "java", "ph", "sylvias", "eatery", "MainActivity.java"),
  `package ph.sylvias.eatery;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import androidx.activity.EdgeToEdge;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int CREAM = Color.parseColor("#FAF6EF");
    private Boolean lastImeVisible = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        EdgeToEdge.enable(this);
        super.onCreate(savedInstanceState);
        hideNativeActionBar();
        applyCreamSystemBars();
        watchIme();
    }

    @Override
    public void onResume() {
        super.onResume();
        hideNativeActionBar();
        applyCreamSystemBars();
        watchIme();
        publishCurrentIme();
    }

    private void hideNativeActionBar() {
        if (getSupportActionBar() != null) {
            getSupportActionBar().hide();
        }
        if (getActionBar() != null) {
            getActionBar().hide();
        }
    }

    private void applyCreamSystemBars() {
        getWindow().getDecorView().setBackgroundColor(CREAM);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(true);
        controller.setAppearanceLightNavigationBars(true);
    }

    private void watchIme() {
        View root = getWindow().getDecorView();
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            publishIme(insets.isVisible(WindowInsetsCompat.Type.ime()));
            return insets;
        });
        ViewCompat.requestApplyInsets(root);
    }

    private void publishCurrentIme() {
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(getWindow().getDecorView());
        if (insets != null) {
            publishIme(insets.isVisible(WindowInsetsCompat.Type.ime()));
        }
    }

    private void publishIme(boolean visible) {
        lastImeVisible = visible;
        if (getBridge() == null || getBridge().getWebView() == null) {
            lastImeVisible = null;
            return;
        }
        String state = visible ? "open" : "closed";
        getBridge().getWebView().post(() -> getBridge().getWebView().evaluateJavascript(
            "document.documentElement.setAttribute('data-sylvia-ime','" + state + "');window.dispatchEvent(new Event('sylvia-ime'));",
            null
        ));
    }
}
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
  gradle = gradle.replace("android {", 'android {\n    namespace "ph.sylvias.eatery"');
} else {
  gradle = gradle.replace(/namespace\s*=\s*"[^"]*"/, 'namespace = "ph.sylvias.eatery"');
}
write(gradlePath, gradle);

const stringsPath = path.join(androidRoot, "app", "src", "main", "res", "values", "strings.xml");
if (existsSync(stringsPath)) {
  let strings = readFileSync(stringsPath, "utf8");
  strings = strings.replace(/<string name="app_name">[^<]*<\/string>/, "<string name=\"app_name\">Sylvia\\'s Eatery</string>");
  strings = strings.replace(/<string name="title_activity_main">[^<]*<\/string>/, "<string name=\"title_activity_main\">Sylvia\\'s Eatery</string>");
  strings = strings.replace(/<string name="package_name">[^<]*<\/string>/, '<string name="package_name">ph.sylvias.eatery</string>');
  strings = strings.replace(/<string name="custom_url_scheme">[^<]*<\/string>/, '<string name="custom_url_scheme">ph.sylvias.eatery</string>');
  write(stringsPath, strings);
}

write(
  path.join(androidRoot, "app", "src", "main", "res", "values", "styles.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>

    <!-- Base application theme. -->
    <style name="AppTheme" parent="Theme.AppCompat.Light.NoActionBar">
        <item name="colorPrimary">@color/colorPrimary</item>
        <item name="colorPrimaryDark">@color/colorPrimaryDark</item>
        <item name="colorAccent">@color/colorAccent</item>
        <item name="windowActionBar">false</item>
        <item name="windowNoTitle">true</item>
        <item name="android:windowBackground">#FAF6EF</item>
        <item name="android:statusBarColor">@android:color/transparent</item>
        <item name="android:navigationBarColor">@android:color/transparent</item>
        <item name="android:windowLightStatusBar">true</item>
        <item name="android:windowLightNavigationBar">true</item>
    </style>

    <style name="AppTheme.NoActionBar" parent="Theme.AppCompat.DayNight.NoActionBar">
        <item name="windowActionBar">false</item>
        <item name="windowNoTitle">true</item>
        <item name="android:background">@null</item>
        <item name="android:windowBackground">#FAF6EF</item>
        <item name="android:statusBarColor">@android:color/transparent</item>
        <item name="android:navigationBarColor">@android:color/transparent</item>
        <item name="android:windowLightStatusBar">true</item>
        <item name="android:windowLightNavigationBar">true</item>
    </style>

    <style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">
        <item name="android:background">#FAF6EF</item>
        <item name="android:windowBackground">#FAF6EF</item>
        <item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>
        <item name="windowActionBar">false</item>
        <item name="windowNoTitle">true</item>
        <item name="android:windowLightStatusBar">true</item>
        <item name="android:windowLightNavigationBar">true</item>
    </style>
</resources>
`,
);

write(
  path.join(androidRoot, "app", "src", "main", "res", "values", "ic_launcher_background.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#FAF6EF</color>
</resources>
`,
);

write(
  path.join(androidRoot, "app", "src", "main", "res", "drawable", "ic_launcher_foreground.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#A84D2B"
        android:pathData="M30,58c0,14 10.5,24 24,24s24,-10 24,-24H30z" />
    <path
        android:fillColor="#E8B44F"
        android:pathData="M38,54c2,-10 8,-16 16,-16s14,6 16,16H38z" />
    <path
        android:fillColor="#00000000"
        android:strokeColor="#35251E"
        android:strokeWidth="3"
        android:strokeLineCap="round"
        android:pathData="M46,28c2,4 2,8 0,12M54,24c2,5 2,10 0,14M62,28c2,4 2,8 0,12" />
</vector>
`,
);

write(
  path.join(androidRoot, "app", "src", "main", "res", "drawable", "ic_launcher_background.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#FAF6EF" />
</shape>
`,
);

for (const name of ["ic_launcher.xml", "ic_launcher_round.xml"]) {
  write(
    path.join(androidRoot, "app", "src", "main", "res", "mipmap-anydpi-v26", name),
    `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background"/>
    <foreground android:drawable="@drawable/ic_launcher_foreground"/>
</adaptive-icon>
`,
  );
}

console.log(`Configured operational Android ${versionName} (${versionCode}).`);
