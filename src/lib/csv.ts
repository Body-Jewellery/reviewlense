/**
 * RFC 4180 CSV, hand-rolled. Fifty lines beat a dependency for a file the
 * browser parses once: quoted fields, doubled quotes, CRLF and LF, newlines
 * inside quotes, a UTF-8 BOM. Rows are kept ragged rather than padded; padding
 * would invent cells in a payroll file.
 */

export type CsvTable = { header: string[]; rows: string[][] };

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      // A bare \r is CRLF's first half; the \n that follows ends the row.
      cell += ch;
    }
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** First non-blank row is the header (trimmed); blank lines are not rows. */
export function parseCsv(text: string): CsvTable {
  const rows = parseCsvRows(text).filter((cells) => cells.some((cell) => cell.trim() !== ""));
  const [header = [], ...body] = rows;
  return { header: header.map((name) => name.trim()), rows: body };
}

/** Quoted only when needed: a comma, a quote, a line break, or edge whitespace that would otherwise be lost. */
export function csvCell(value: string) {
  return /[",\r\n]/.test(value) || /^\s|\s$/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** CRLF line endings: the dialect every payroll tool and Excel read without complaint. */
export function toCsv(rows: string[][]) {
  return `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
