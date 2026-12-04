import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner";
import { ThemeProvider } from "@/components/theme-provider";
import { AdminNav } from "./nav";

export const metadata: Metadata = {
  title: "SenseNova Proxy",
  description: "SenseNova 自动故障转移代理",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body className="antialiased">
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <div className="min-h-screen bg-background">
            <AdminNav>{children}</AdminNav>
          </div>
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}
