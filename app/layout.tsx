import type { Metadata, Viewport } from "next";
import { Inter, Manrope } from "next/font/google";
import "./globals.css";
import "./theme.css";
import "./loaders.css";
import "./marketing.css";
import "./brand.css";
import "./ui-kit.css";
import "./features.css";
import "./dark.css";
import "./feedback.css";
import "./responsive.css";
import "./mobile.css";
// The design system loads last so its tokens and primitives own every surface.
import "./design.css";
// The experience layer (shell, colours, page compositions) loads after it.
import "./redesign.css";
import { THEME_SCRIPT } from "@/lib/theme";
import { AuthProvider } from "@/components/AuthProvider";
import { FeedbackProvider } from "@/components/Feedback";
import { MotionProvider } from "@/components/motion/MotionProvider";

const manrope = Manrope({
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500", "600", "700", "800"],
  variable: "--font-manrope",
});

const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500", "600", "700"],
  variable: "--font-inter",
});

export const metadata: Metadata = {
  title: {
    default: "Knowrevo — Your knowledge. Your next customer.",
    template: "%s · Knowrevo",
  },
  description:
    "Knowrevo researches prospects, writes from your business knowledge, sends from your Gmail and tracks every open and reply — in one workspace.",
  applicationName: "Knowrevo",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/brand/knowrevo-icon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/brand/knowrevo-icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/brand/knowrevo-icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/brand/knowrevo-icon-180.png", sizes: "180x180", type: "image/png" }],
  },
  openGraph: {
    title: "Knowrevo — Your knowledge. Your next customer.",
    description:
      "Research prospects, write better emails and know when they respond. Outreach that understands your business.",
    siteName: "Knowrevo",
    type: "website",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f7f7f5" },
    { media: "(prefers-color-scheme: dark)", color: "#0d1014" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${manrope.variable} ${inter.variable}`} suppressHydrationWarning>
      <head>
        {/* Sets data-theme before first paint so a dark reload never flashes white. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <MotionProvider>
          <FeedbackProvider>
            <AuthProvider>{children}</AuthProvider>
          </FeedbackProvider>
        </MotionProvider>
      </body>
    </html>
  );
}
