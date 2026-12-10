import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadCsv } from "./csv";

describe("downloadCsv", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("clicks a temporary link to a CSV blob and cleans up", async () => {
    const clicked: { href: string; download: string }[] = [];
    const a = { href: "", download: "", click: () => clicked.push({ href: a.href, download: a.download }), remove: vi.fn() };
    const doc = { createElement: vi.fn(() => a), body: { appendChild: vi.fn() } } as unknown as Document;
    const created: Blob[] = [];
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: (b: Blob) => (created.push(b), "blob:1"), revokeObjectURL: revoke });

    downloadCsv("hours-2026-12-01-to-2026-12-07", "a,b\r\n", doc);

    expect(clicked).toEqual([{ href: "blob:1", download: "hours-2026-12-01-to-2026-12-07.csv" }]);
    expect(a.remove).toHaveBeenCalled();
    expect(created[0].type).toBe("text/csv;charset=utf-8");
    const bytes = new Uint8Array(await created[0].arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM keeps Excel from garbling names
    expect(new TextDecoder().decode(bytes.slice(3))).toBe("a,b\r\n");
    await new Promise((r) => setTimeout(r, 0));
    expect(revoke).toHaveBeenCalledWith("blob:1");
  });
});
