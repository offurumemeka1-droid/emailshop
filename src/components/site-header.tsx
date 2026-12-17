import { Link } from "@tanstack/react-router";

const linkClass =
  "border-2 border-transparent px-3 py-1.5 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground";
const activeClass = "border-foreground! bg-card text-foreground! shadow-hard-sm";

export function SiteHeader() {
  return (
    <header className="border-b-2 border-foreground bg-background">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-4">
        <Link to="/" className="flex items-center gap-2">
          <span className="flex size-8 items-center justify-center border-2 border-foreground bg-brand font-display text-lg font-extrabold text-brand-foreground">
            @
          </span>
          <span className="font-display text-xl font-extrabold tracking-tight">Email Shop</span>
        </Link>
        <nav className="flex items-center gap-1" aria-label="Tools">
          <Link
            to="/"
            className={linkClass}
            activeProps={{ className: activeClass }}
            activeOptions={{ exact: true }}
          >
            Extractor
          </Link>
          <Link to="/verify" className={linkClass} activeProps={{ className: activeClass }}>
            Verifier
          </Link>
          <Link to="/send" className={linkClass} activeProps={{ className: activeClass }}>
            Sender
          </Link>
        </nav>
      </div>
    </header>
  );
}
