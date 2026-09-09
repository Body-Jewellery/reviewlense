/**
 * Browser-side file downloads. Nothing here touches the server: the bytes are
 * built in the page and handed to the user through a blob URL.
 */

export function downloadText(filename: string, text: string, type = "text/csv;charset=utf-8") {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type }));
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Released after the click has been handed off; revoking synchronously
  // cancels the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/**
 * Quotes, escapes and downloads a CSV. Cells beginning = + - @ are prefixed
 * with an apostrophe: review text and artist names come from the public, and
 * Excel would otherwise execute them as formulas.
 *
 * Not for the payroll file - its cells are the owner's own data and "-330" has
 * to stay a number. That path serialises with lib/csv toCsv() and calls
 * downloadText() directly.
 */
export function downloadCsv(filename: string, rows: string[][]) {
  const safe = (cell: string) => (/^[=+\-@]/.test(cell) ? `'${cell}` : cell);
  const csv = rows.map((row) => row.map((cell) => `"${safe(cell).replaceAll('"', '""')}"`).join(",")).join("\n");
  downloadText(filename, csv);
}
