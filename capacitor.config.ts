import type { CapacitorConfig } from "@capacitor/cli";

const operational = process.env.SYLVIA_ANDROID_TARGET === "admin";

const config: CapacitorConfig = {
  appId: operational ? "ph.sylvias.eatery" : "ph.sylvias.eatery.feasibility",
  appName: operational ? "Sylvia's Eatery" : "Sylvia Feasibility",
  webDir: "out",
  android: {
    allowMixedContent: false,
    path: operational ? "android-admin" : "android",
    loggingBehavior: operational ? "none" : "debug",
  },
  server: {
    androidScheme: "https",
  },
  plugins: {
    SystemBars: {
      insetsHandling: "css",
      initialViewportFitValueHint: "cover",
      style: "LIGHT",
      hidden: false,
    },
  },
};

export default config;
