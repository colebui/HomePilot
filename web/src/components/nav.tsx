"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Today" },
  { href: "/upcoming", label: "Upcoming" },
  { href: "/activity", label: "Activity" },
  { href: "/spend", label: "Spending" },
  { href: "/agent", label: "Agent" },
  { href: "/models", label: "Models" },
  { href: "/gateway", label: "Gateway" },
  { href: "/keys", label: "Keys" },
] as const;

function NavLinks({ path }: { path: string | null }) {
  return (
    <nav aria-label="Main" className="-mx-1 flex max-w-full gap-1 overflow-x-auto rounded-xl bg-surface-2 p-1 text-sm">
      {LINKS.map((l) => {
        const active = path !== null && (l.href === "/" ? path === "/" : path.startsWith(l.href));
        return (
          <Link
            key={l.href}
            href={l.href}
            aria-current={active ? "page" : undefined}
            className={`whitespace-nowrap rounded-lg px-3 py-1.5 font-medium transition-colors ${
              active ? "bg-surface text-ink shadow-sm" : "text-ink-2 hover:text-ink"
            }`}
          >
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Shown while the path is not known yet (pages with a dynamic id are not prerendered). */
export function NavFallback() {
  return <NavLinks path={null} />;
}

export function Nav() {
  const path = usePathname();
  if (path === "/login") return null;
  return <NavLinks path={path} />;
}
