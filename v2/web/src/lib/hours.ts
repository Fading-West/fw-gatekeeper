// Hours export pages (CONTRACT 5.5): records.hours returns one bounded page and a cursor; the dashboard follows the
// cursors and joins the pages. Every page stays a live query, so the joined rows update like any other view.
import { useQueries } from "convex/react";
import { useMemo, useState } from "react";
import type { FactoryDate, HoursPage, HoursRow } from "../../../domain";
import { compareHoursRows } from "../../../domain/csv";
import { api } from "../convex";

export type Cursor = string | null;

/**
 * The cursor chain implied by the loaded pages: page i+1 starts at page i's cursor, and the chain ends at the first
 * page without one. Returns `cursors` itself when nothing changes (pages still loading keep the chain as it is).
 */
export function nextCursors(cursors: Cursor[], pages: (HoursPage | undefined)[]): Cursor[] {
  for (let i = 0; i < cursors.length; i++) {
    const p = pages[i];
    if (p === undefined) return cursors;
    if (p.cursor === null) return i + 1 === cursors.length ? cursors : cursors.slice(0, i + 1);
    if (cursors[i + 1] !== p.cursor) return [...cursors.slice(0, i + 1), p.cursor];
  }
  return cursors;
}

/**
 * Every row once the whole chain is loaded, unbroken and ends, else undefined. Unbroken: each page's cursor is the one
 * the next page was requested with. A live page can move its cursor (rows added before it); until the next page is
 * re-requested from there, joining would repeat or drop rows, so the caller waits for the chain to settle.
 */
export function joinPages(cursors: Cursor[], pages: (HoursPage | undefined)[]): HoursRow[] | undefined {
  if (pages.length !== cursors.length || pages.some((p) => p === undefined)) return undefined;
  if (pages.some((p, i) => p!.cursor !== (i + 1 < cursors.length ? cursors[i + 1] : null))) return undefined;
  return pages.flatMap((p) => p!.rows).sort(compareHoursRows);
}

/** All hours rows for a range (undefined while loading; throws a page's error for the nearest Boundary). */
export function useHoursRows(range: { from: FactoryDate; to: FactoryDate } | null): HoursRow[] | undefined {
  const key = range ? `${range.from}|${range.to}` : "";
  const [chain, setChain] = useState<{ key: string; cursors: Cursor[] }>({ key, cursors: [null] });
  const cursors = useMemo(() => (chain.key === key ? chain.cursors : [null]), [chain, key]);
  const queries = useMemo(
    () => (range ? Object.fromEntries(cursors.map((cursor, i) => [String(i), { query: api.records.hours, args: { from: range.from, to: range.to, cursor } }])) : {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key and cursors identify the queries
    [key, cursors],
  );
  const results = useQueries(queries);
  const pages = cursors.map((_, i) => {
    const r = results[String(i)];
    if (r instanceof Error) throw r;
    return r as HoursPage | undefined;
  });
  // Adjust the chain while rendering (React's "state from previous renders" pattern); it settles once the pages do.
  const next = nextCursors(cursors, pages);
  if (next !== cursors) setChain({ key, cursors: next });
  return range ? joinPages(cursors, pages) : undefined;
}
