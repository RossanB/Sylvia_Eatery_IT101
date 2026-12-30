import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const jdk = process.env.SYLVIA_ANDROID_JDK ?? "";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
if (!jdk || !existsSync(path.join(jdk, "bin", "java.exe"))) {
  console.error("Set SYLVIA_ANDROID_JDK to the Temurin 21 directory for this process.");
  process.exit(1);
}
if (!sdk || !existsSync(sdk)) {
  console.error("Set ANDROID_HOME to the verified Android SDK directory for this process.");
  process.exit(1);
}

const env = {
  ...process.env,
  JAVA_HOME: jdk,
  ANDROID_HOME: sdk,
  ANDROID_SDK_ROOT: sdk,
  PATH: `${path.join(jdk, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
};

const androidDir = path.join(process.cwd(), "android-admin");
const version = spawnSync("gradlew.bat", ["--version"], {
  cwd: androidDir,
  env,
  encoding: "utf8",
  shell: true,
});
process.stdout.write(version.stdout ?? "");
process.stderr.write(version.stderr ?? "");
if ((version.status ?? 1) !== 0) process.exit(version.status ?? 1);
if (!/JVM:\s+21\./.test(`${version.stdout}\n${version.stderr}`)) {
  console.error("Gradle is not using JVM 21.");
  process.exit(1);
}

const built = spawnSync("gradlew.bat", ["assembleDebug", "--no-daemon", "--max-workers=2"], {
  cwd: androidDir,
  env,
  stdio: "inherit",
  shell: true,
});
if ((built.status ?? 1) !== 0) process.exit(built.status ?? 1);

const apk = path.join(process.cwd(), "android-admin", "app", "build", "outputs", "apk", "debug", "app-debug.apk");
if (!existsSync(apk)) {
  console.error("The operational debug APK was not produced.");
  process.exit(1);
}

const outDir = process.env.SYLVIA_ANDROID_APK_DIR;
if (outDir) {
  mkdirSync(outDir, { recursive: true });
  const name = process.env.SYLVIA_ANDROID_APK_NAME ?? "SylviasEatery-admin-debug.apk";
  copyFileSync(apk, path.join(outDir, name));
  console.log(`Copied operational debug APK to ${path.join(outDir, name)}`);
}
