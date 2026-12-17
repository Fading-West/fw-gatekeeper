// Copy plain text. The Clipboard API is missing outside secure contexts (plain http on a LAN address) and can be
// refused by the browser, so callers get false and show the text selected for Ctrl+C instead.

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Older path for the fallback: copy whatever is selected (the caller selects the text first). */
export function copySelection(): boolean {
  try {
    return typeof document !== "undefined" && document.execCommand("copy");
  } catch {
    return false;
  }
}
