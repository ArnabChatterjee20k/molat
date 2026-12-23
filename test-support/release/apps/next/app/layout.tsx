import "@molat/elements/styles.css";
import type { ReactNode } from "react";

export const metadata = { title: "Molat in a Next.js app", icons: "data:," };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
