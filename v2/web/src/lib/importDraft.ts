// Hand-off from the Add worker dialog to People > Import workers: several names pasted into the name field open the
// import preview with that text (and the department typed so far) already filled in.
export interface ImportDraft {
  text: string;
  department: string;
}

let draft: ImportDraft | null = null;

export const setImportDraft = (d: ImportDraft) => {
  draft = d;
};
/** Read without clearing (StrictMode runs state initializers twice); the page clears it once mounted. */
export const peekImportDraft = () => draft;
export const clearImportDraft = () => {
  draft = null;
};

/** Two or more non-blank lines: a list, not one name. */
export const isList = (text: string) => text.split(/\r?\n/).filter((l) => l.trim()).length > 1;
