import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Æthelgard",
  description: "A persistent-memory RPG engine — the chat is a draft, the files are the record.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
