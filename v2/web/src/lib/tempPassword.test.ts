import { afterEach, describe, expect, it, vi } from "vitest";
import { AMBIGUOUS, generateTempPassword } from "./tempPassword";
import { passwordProblem } from "./validate";

afterEach(() => vi.restoreAllMocks());

describe("generateTempPassword", () => {
  it("always meets the password rule, never uses look-alike characters, and has the Kmt4-Rqx7-Bnw9 shape", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const pw = generateTempPassword();
      expect(passwordProblem(pw)).toBeNull();
      expect(pw).toMatch(/^([A-Z][a-z]{2}\d-){2}[A-Z][a-z]{2}\d$/);
      for (const c of AMBIGUOUS) expect(pw).not.toContain(c);
      seen.add(pw);
    }
    expect(seen.size).toBe(20_000); // ~50 bits: a repeat in 20k draws would mean a broken source
  });

  it("draws from crypto.getRandomValues", () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    generateTempPassword();
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls.every(([a]) => a instanceof Uint32Array)).toBe(true);
  });

  it("uses every allowed character (no modulo bias toward the start of a set) and rejects values past the even cut", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 4000; i++) for (const c of generateTempPassword().replace(/-/g, "")) counts.set(c, (counts.get(c) ?? 0) + 1);
    expect([...counts.keys()].sort().join("")).toBe("23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz");
    // A source that first returns the top Uint32 (past the cut for every set size) is retried, not folded with %.
    const values = [0xffff_ffff, 0];
    let k = 0;
    const pw = generateTempPassword((a) => (a[0] = values[Math.min(k++, 1)]));
    expect(pw).toBe("Aaa2-Aaa2-Aaa2");
    expect(k).toBe(13); // 12 characters plus the one rejected draw
  });
});
