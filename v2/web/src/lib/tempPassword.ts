// Temporary passwords an admin hands over when adding an account or resetting a password (R-AUTH-02).
// Shaped "Kmt4-Rqx7-Bnw9": three groups of capital, lowercase, lowercase, digit, so every one meets the password rule
// (passwordProblem) by construction, reads aloud easily, and has no look-alike characters (no O/0, I/l/1, o).
// About 50 bits from crypto.getRandomValues; the person replaces it at first sign-in (mustChangePassword).

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I, O
const LOWER = "abcdefghijkmnpqrstuvwxyz"; // no l, o
const DIGIT = "23456789"; // no 0, 1
const GROUP = [UPPER, LOWER, LOWER, DIGIT];
const GROUPS = 3;

/** Fills the array with random values in place (crypto.getRandomValues; tests pass their own). */
export type Fill = (a: Uint32Array<ArrayBuffer>) => unknown;
const cryptoFill: Fill = (a) => globalThis.crypto.getRandomValues(a);

/** A uniform index below n, without modulo bias. */
function below(n: number, fill: Fill): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    fill(buf);
    const v = buf[0];
    if (v < limit) return v % n;
  }
}

export function generateTempPassword(fill: Fill = cryptoFill): string {
  const groups: string[] = [];
  for (let g = 0; g < GROUPS; g++) groups.push(GROUP.map((set) => set[below(set.length, fill)]).join(""));
  return groups.join("-");
}

/** Characters that never appear in a generated password (easily misread). */
export const AMBIGUOUS = "O0oIl1";
