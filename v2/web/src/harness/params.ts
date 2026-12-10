// TEST HARNESS ONLY. Harness switches are read once from the first URL (?as=viewer, ?signedout=1, ...)
// so they survive in-app navigation.
const initial = typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);
export const harnessParam = (k: string) => initial.get(k);
