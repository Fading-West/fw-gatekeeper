// Auth gate, app shell (rail on desktop, tab bar on phone), and lazily loaded areas.
import { useAuthActions } from "@convex-dev/auth/react";
import { useConvexAuth, useQuery } from "convex/react";
import { lazy, type ReactNode, Suspense, useEffect } from "react";
import type { FactorySettingsView, MeView } from "../../domain";
import { api } from "./convex";
import { Link, matchPath, navigate, useLocation } from "./lib/router";
import { makeSession, SessionContext, useSession, useToday } from "./lib/session";
import { ROLE_TEXT } from "./lib/labels";
import { Boundary, Button, cx, Loading, StagingNotice } from "./ui";

const Login = lazy(() => import("./areas/Login"));
const ChangePassword = lazy(() => import("./areas/Login").then((m) => ({ default: m.ForcedPasswordChange })));
const Today = lazy(() => import("./areas/Today"));
const Review = lazy(() => import("./areas/Review"));
const People = lazy(() => import("./areas/People"));
const Worker = lazy(() => import("./areas/Worker"));
const EnrollQueue = lazy(() => import("./areas/EnrollQueue"));
const Import = lazy(() => import("./areas/Import"));
const Kiosks = lazy(() => import("./areas/Kiosks"));
const Records = lazy(() => import("./areas/Records"));
const Settings = lazy(() => import("./areas/Settings"));

export function App() {
  const { isLoading, isAuthenticated } = useConvexAuth();
  if (isLoading) return <Splash />;
  if (!isAuthenticated) return <Suspense fallback={<Splash />}><Login /></Suspense>;
  return <SignedIn />;
}

function Splash({ children }: { children?: ReactNode }) {
  return (
    <div className="grid min-h-dvh place-items-center p-6 text-center text-muted" role="status">
      {children ?? "Loading…"}
    </div>
  );
}

function SignedIn() {
  const me = useQuery(api.members.me, {});
  const { signOut } = useAuthActions();
  const { path } = useLocation();
  useEffect(() => {
    if (me && path === "/login") navigate("/", { replace: true });
  }, [me, path]);
  if (me === undefined) return <Splash />;
  if (me === null)
    return (
      <Splash>
        <p className="mb-3 text-ink">This sign-in has no dashboard account. Ask an admin to add you.</p>
        <Button onClick={() => void signOut()}>Sign out</Button>
      </Splash>
    );
  if (me.mustChangePassword) return <Suspense fallback={<Splash />}><ChangePassword me={me} /></Suspense>;
  return <WithSettings me={me} />;
}

function WithSettings({ me }: { me: MeView }) {
  const settings = useQuery(api.settings.get, {});
  if (settings === undefined) return <Splash />;
  return <Ready me={me} settings={settings} />;
}

function Ready({ me, settings }: { me: MeView; settings: FactorySettingsView }) {
  return (
    <SessionContext.Provider value={makeSession(me, settings)}>
      <Shell />
    </SessionContext.Provider>
  );
}

// ---------------------------------------------------------------- routes

const ROUTES: { pattern: string; render: (p: Record<string, string>) => ReactNode }[] = [
  { pattern: "/", render: () => <Today /> },
  { pattern: "/review", render: () => <Review /> },
  { pattern: "/people", render: () => <People /> },
  { pattern: "/people/import", render: () => <Import /> }, // before /people/:id
  { pattern: "/people/enroll", render: () => <EnrollQueue /> },
  { pattern: "/people/:id", render: (p) => <Worker workerId={p.id} /> },
  { pattern: "/kiosks", render: () => <Kiosks /> },
  { pattern: "/records", render: () => <Records /> },
  { pattern: "/settings", render: () => <Settings /> },
];

function Routes() {
  const { path } = useLocation();
  for (const r of ROUTES) {
    const params = matchPath(r.pattern, path);
    if (params) return <Boundary key={path}>{r.render(params)}</Boundary>;
  }
  if (path === "/login") return null;
  return (
    <div className="py-10 text-center">
      <p className="mb-3 font-medium">There's no page here.</p>
      <Link href="/" className="font-semibold text-action underline">
        Go to Today
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------- shell

type IconName = "today" | "review" | "people" | "kiosks" | "records" | "settings";
const NAV: { href: string; label: string; icon: IconName }[] = [
  { href: "/", label: "Today", icon: "today" },
  { href: "/review", label: "Review", icon: "review" },
  { href: "/people", label: "People", icon: "people" },
  { href: "/kiosks", label: "Kiosks", icon: "kiosks" },
  { href: "/records", label: "Records", icon: "records" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

const ICON_PATHS: Record<IconName, string> = {
  today: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  review: "M9 11l2 2 4-4M5 4h14v16H5z",
  people: "M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM21 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8",
  kiosks: "M7 3h10v18H7zM12 17h.01M10 7h4",
  records: "M4 5h16M4 10h16M4 15h10M4 20h7",
  settings: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4",
};

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cx("size-5", className)}>
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

function isActive(href: string, path: string) {
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}

function ReviewBadge() {
  const today = useToday();
  const counts = useQuery(api.exceptions.counts, { date: today });
  if (!counts?.open) return null;
  return (
    <span className={cx("ml-auto rounded-full px-1.5 text-[11px] leading-5 font-bold text-white", counts.critical ? "bg-crit" : "bg-warn")}>
      <span className="sr-only">, </span>
      {counts.open}
      <span className="sr-only"> open</span>
    </span>
  );
}

function Shell() {
  const { me, settings } = useSession();
  const { signOut } = useAuthActions();
  const { path } = useLocation();
  return (
    <div className="flex min-h-dvh flex-col md:grid md:grid-cols-[13.5rem_1fr]">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2">
        Skip to content
      </a>
      {/* desktop rail */}
      <div className="hidden border-r border-line bg-surface md:block">
      <aside className="sticky top-0 flex h-dvh flex-col">
        <div className="px-5 pt-5 pb-4">
          <p className="text-[15px] leading-tight font-bold">{settings.factoryName || "Gatekeeper"}</p>
          <p className="text-xs text-muted">Attendance</p>
        </div>
        <nav aria-label="Main" className="flex flex-col gap-0.5 px-2">
          {NAV.map((n) => {
            const active = isActive(n.href, path);
            return (
              <Link
                key={n.href}
                href={n.href}
                aria-current={active ? "page" : undefined}
                className={cx(
                  "flex items-center gap-3 rounded-md px-3 py-2 text-[15px] font-medium no-underline",
                  active ? "bg-action text-white" : "text-ink hover:bg-paper",
                )}
              >
                <Icon name={n.icon} />
                {n.label}
                {n.href === "/review" && <ReviewBadge />}
              </Link>
            );
          })}
        </nav>
        <div className="mt-auto border-t border-line px-5 py-4 text-sm">
          <p className="truncate font-medium">{me.name}</p>
          <p className="text-muted">{ROLE_TEXT[me.role]}</p>
          <button type="button" className="mt-2 font-semibold text-action hover:underline" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </aside>
      </div>

      {/* phone top bar */}
      <header className="sticky top-0 z-20 flex h-12 items-center justify-between border-b border-line bg-surface/95 px-4 backdrop-blur md:hidden">
        <p className="truncate text-[15px] font-bold">{settings.factoryName || "Gatekeeper"}</p>
        <p className="text-xs text-muted">{me.name}</p>
      </header>

      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 pt-5 pb-8 md:px-8 md:pt-8 md:pb-12">
        <StagingNotice />
        <Suspense fallback={<Loading rows={5} />}>
          <Routes />
        </Suspense>
      </main>

      {/* phone tab bar */}
      <nav aria-label="Main" className="sticky bottom-0 z-20 grid grid-cols-6 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden">
        {NAV.map((n) => {
          const active = isActive(n.href, path);
          return (
            <Link
              key={n.href}
              href={n.href}
              aria-current={active ? "page" : undefined}
              className={cx("relative flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium no-underline", active ? "text-action" : "text-muted")}
            >
              {active && <span aria-hidden className="absolute inset-x-3 top-0 h-0.5 rounded-b bg-action" />}
              <Icon name={n.icon} />
              {n.label}
              {n.href === "/review" && (
                <span className="absolute top-1 right-2">
                  <ReviewBadge />
                </span>
              )}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
