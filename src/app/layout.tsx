import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "DocuDrift — docs that drift get fixed",
  description:
    "DocuDrift scans your documentation against your actual code, finds drift, and opens PRs that fix it. Never auto-merged.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
