import type { Metadata, Viewport } from "next";
import { AndroidBackButton } from "@/components/android-back-button";
import { AndroidGate } from "@/components/android-gate";
import { AndroidSystemBars } from "@/components/android-system-bars";
import { ProductSaveProvider } from "@/components/product-save-feedback";
import { PreviewProvider } from "@/components/preview-provider";
import "./globals.css";

export const metadata: Metadata = {
  title: "Sylvia's Eatery",
  description: "Private shop preview for inventory, prices, stock, and attendance.",
  applicationName: "Sylvia's Eatery",
  manifest: "/manifest.webmanifest",
  icons: { icon: "/icon.svg" },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: "#FAF6EF",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <PreviewProvider>
          <AndroidBackButton />
          <AndroidSystemBars />
          <AndroidGate><ProductSaveProvider>{children}</ProductSaveProvider></AndroidGate>
        </PreviewProvider>
      </body>
    </html>
  );
}
