import type { Metadata } from "next";
import Link from "next/link";
import { CarIcon } from "lucide-react";
import "./globals.css";

export const metadata: Metadata = {
  title: "V2X Edge/Fog/Cloud — Supervision temps réel",
  description:
    "Tableau de bord du projet « Réseaux V2X, Edge et Fog Computing » : simulation SUMO + YAFS, architectures A-E, scénario d'accident.",
};

const links = [
  { href: "/", label: "Télémétrie" },
  { href: "/comparaison", label: "Comparaison" },
  { href: "/architectures", label: "Architectures" },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="fr">
      <body>
        <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/90 backdrop-blur">
          <div className="mx-auto flex max-w-[1500px] items-center gap-6 px-6 py-3">
            <Link href="/" className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-sky-600 text-white shadow-sm">
                <CarIcon className="h-5 w-5" aria-hidden />
              </span>
              <div>
                <div className="text-sm font-bold tracking-wide text-sky-700">
                  V2X · EDGE · FOG · CLOUD
                </div>
                <div className="text-[11px] text-slate-500">
                  Réseaux V2X, Edge et Fog Computing — SUMO + TraCI + YAFS
                </div>
              </div>
            </Link>
            <nav className="ml-auto flex items-center gap-1">
              {links.map((l) => (
                <Link key={l.href} href={l.href} className="nav-link">
                  {l.label}
                </Link>
              ))}
            </nav>
          </div>
        </header>
        <main className="mx-auto max-w-[1500px] px-6 py-5">{children}</main>
      </body>
    </html>
  );
}
