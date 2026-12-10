// Browser download for the hours CSV. The CSV text itself (R-HOURS-04, formula-injection safe) is
// domain/csv.ts hoursCsv, shared with the backend.

/** Save text as a .csv file. A BOM keeps Excel from mangling non-ASCII names. */
export function downloadCsv(filename: string, text: string, doc: Document = document) {
  const url = URL.createObjectURL(new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" }));
  const a = doc.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
