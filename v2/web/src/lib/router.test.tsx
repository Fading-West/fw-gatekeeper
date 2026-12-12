import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchPath, navigate, parseHref, setQuery, withQuery } from "./router";

describe("router helpers", () => {
  it("matches static and param routes", () => {
    expect(matchPath("/", "/")).toEqual({});
    expect(matchPath("/review", "/review")).toEqual({});
    expect(matchPath("/people/:id", "/people/j97abc")).toEqual({ id: "j97abc" });
    expect(matchPath("/people/:id", "/people/a%20b")).toEqual({ id: "a b" });
    expect(matchPath("/people/:id", "/people")).toBeNull();
    expect(matchPath("/people", "/kiosks")).toBeNull();
    expect(matchPath("/review", "/review/")).toEqual({});
  });

  it("treats an invalid encoded path segment as a route miss", () => {
    expect(matchPath("/people/:id", "/people/worker%")).toBeNull();
    expect(matchPath("/people/:id", "/people/%E2%82")).toBeNull();
    expect(matchPath("/people/:id", "/people/worker%25")).toEqual({ id: "worker%" });
  });

  it("parses and edits query strings", () => {
    const { path, query } = parseHref("/review?date=2026-12-09&exception=x1");
    expect(path).toBe("/review");
    expect(query.get("date")).toBe("2026-12-09");
    expect(withQuery("/review?date=2026-12-09&exception=x1", { exception: null, panel: "closeout" })).toBe(
      "/review?date=2026-12-09&panel=closeout",
    );
    expect(withQuery("/review?show=all", { show: "" })).toBe("/review");
    expect(withQuery("/", { show: "missing" })).toBe("/?show=missing");
  });
});

describe("navigate", () => {
  let href = "/";
  const listeners: (() => void)[] = [];
  const pushState = vi.fn((_s: unknown, _t: string, to: string) => (href = to));
  const replaceState = vi.fn((_s: unknown, _t: string, to: string) => (href = to));
  const scrollTo = vi.fn();

  beforeEach(() => {
    href = "/";
    pushState.mockClear();
    replaceState.mockClear();
    scrollTo.mockClear();
    vi.stubGlobal("window", {
      history: { pushState, replaceState },
      get location() {
        const { path, query } = parseHref(href);
        const qs = query.toString();
        return { pathname: path, search: qs ? `?${qs}` : "" };
      },
      scrollTo,
      addEventListener: (_: string, l: () => void) => listeners.push(l),
      removeEventListener: () => undefined,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("pushes a new entry and scrolls to the top on a new page", () => {
    navigate("/people");
    expect(pushState).toHaveBeenCalledWith(null, "", "/people");
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("does not scroll when only the query changes, and ignores no-op navigation", () => {
    navigate("/review");
    scrollTo.mockClear();
    navigate("/review?exception=x1");
    expect(scrollTo).not.toHaveBeenCalled();
    pushState.mockClear();
    navigate("/review?exception=x1");
    expect(pushState).not.toHaveBeenCalled();
  });

  it("setQuery replaces by default and keeps other params", () => {
    href = "/?show=missing";
    setQuery({ q: "ana" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/?show=missing&q=ana");
    expect(pushState).not.toHaveBeenCalled();
  });
});
