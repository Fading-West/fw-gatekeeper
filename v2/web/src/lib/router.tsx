// Tiny history-based router (CONTRACT §9: no router dependency).
import { type AnchorHTMLAttributes, type MouseEvent, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

const snapshot = () => window.location.pathname + window.location.search;

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to === snapshot()) return;
  const samePath = parseHref(to).path === window.location.pathname;
  window.history[opts.replace ? "replaceState" : "pushState"](null, "", to);
  notify();
  if (!opts.replace && !samePath) window.scrollTo?.(0, 0);
}

export interface Location {
  path: string;
  query: URLSearchParams;
}

export function parseHref(href: string): Location {
  const i = href.indexOf("?");
  return { path: i < 0 ? href : href.slice(0, i), query: new URLSearchParams(i < 0 ? "" : href.slice(i + 1)) };
}

export function useLocation(): Location {
  const href = useSyncExternalStore(subscribe, snapshot, () => "/");
  return parseHref(href);
}

/** Match "/people/:id" against a path. Returns params or null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) {
      try {
        params[p[i].slice(1)] = decodeURIComponent(s[i]);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return null;
      }
    } else if (p[i] !== s[i]) return null;
  }
  return params;
}

/** Same path with some query params set (null/"" removes them). */
export function withQuery(href: string, patch: Record<string, string | null | undefined>): string {
  const { path, query } = parseHref(href);
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === "") query.delete(k);
    else query.set(k, v);
  }
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Update the current URL's query (replace by default: filters should not flood history). */
export function setQuery(patch: Record<string, string | null | undefined>, opts: { replace?: boolean } = { replace: true }) {
  navigate(withQuery(snapshot(), patch), opts);
}

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!href.startsWith("/")) return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={handle} {...rest} />;
}
