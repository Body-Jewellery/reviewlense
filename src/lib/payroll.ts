import type { BonusRow } from "./bonus";
import { normaliseName, round2 } from "./bonus";
import type { CsvTable } from "./csv";

/**
 * Applies calculated bonuses to the payroll CSV. Runs in the browser, so the
 * payroll never reaches the server.
 *
 * Two shapes of file are understood:
 *
 * - **template** - the owner's payroll sheet already carries Commission,
 *   Influencer and Review columns (09 Sep 2026). Those cells are filled in
 *   place: POS 1% -> Commission, Influencer 1% -> Influencer, Review bonus ->
 *   Review. The wages column ("Total Gross") moves by the difference between
 *   what the three cells held and what they hold now, so a sheet that was
 *   already part-filled is adjusted, never paid twice. Nothing is appended. A
 *   row with no name whose wages cell equalled the sum of the named rows is a
 *   totals row and is rewritten to the new sum; any other unnamed row is left.
 * - **append** - any other file. The bonus columns and a Final wage are
 *   appended and the original wage column is never edited.
 *
 * In both modes every cell this code did not write is byte-identical to the
 * input, so the file stays comparable with what the payroll system produced.
 */

export const BONUS_COLUMNS = ["POS 1%", "Influencer 1%", "Review bonus", "Total bonus"] as const;
export const FINAL_WAGE_COLUMN = "Final wage";
/** The owner's own headings, matched ignoring case and surrounding whitespace. */
export const TEMPLATE_COLUMNS = { pos: "Commission", influencer: "Influencer", review: "Review" } as const;

export type PayrollOutput = {
  mode: "template" | "append";
  header: string[];
  rows: string[][];
  /** Payroll rows that found a bonus row. */
  matched: number;
  /** Staff with a bonus but no payroll row - money that would otherwise be lost. */
  missing: string[];
  /** Payroll rows with no bonus row; they are listed for the eye. */
  unmatchedPayroll: string[];
  /** Payroll rows whose wage cell did not read as a number: append mode leaves the final wage blank, template mode leaves the wage cell as it was. */
  badWages: string[];
  /** Column indexes this run wrote to, for the preview to highlight. */
  changedColumns: number[];
  /** Template mode only: a totals row equalled the column sum and was rewritten to the new sum. */
  footerUpdated: boolean;
};

/** "£1,500.00" -> 1500; "n/a" -> NaN. Strips currency and thousands separators, nothing cleverer. */
export function parseWage(cell: string) {
  const cleaned = cell.replace(/[^0-9.-]/g, "");
  return cleaned === "" ? NaN : Number(cleaned);
}

/** The spellings of a payroll name that count as the same person as a Shopify name. */
function nameKeys(name: string) {
  const keys = [normaliseName(name)];
  // "Rees, Hannah" is Hannah Rees.
  const comma = name.indexOf(",");
  if (comma > -1) keys.push(normaliseName(`${name.slice(comma + 1)} ${name.slice(0, comma)}`));
  return keys;
}

const money = (value: number) => value.toFixed(2);
const headingKey = (heading: string) => heading.replace(/\s+/g, " ").trim().toLowerCase();
/** A blank cell is 0; anything else must read as money, or the row's wage is not touched. */
const heldAmount = (cell: string | undefined) => ((cell ?? "").trim() === "" ? 0 : parseWage(cell ?? ""));

/** Indexes of the three template columns, or null when the sheet does not have all of them. */
export function templateColumns(header: string[]) {
  const find = (name: string) => header.findIndex((heading) => headingKey(heading) === name.toLowerCase());
  const pos = find(TEMPLATE_COLUMNS.pos);
  const influencer = find(TEMPLATE_COLUMNS.influencer);
  const review = find(TEMPLATE_COLUMNS.review);
  return pos > -1 && influencer > -1 && review > -1 ? { pos, influencer, review } : null;
}

export function applyBonuses(table: CsvTable, nameColumn: string, wagesColumn: string, bonuses: BonusRow[]): PayrollOutput {
  const nameIndex = table.header.indexOf(nameColumn);
  const wagesIndex = table.header.indexOf(wagesColumn);
  if (nameIndex === -1) throw new Error(`Payroll column "${nameColumn}" is not in the header.`);
  if (wagesIndex === -1) throw new Error(`Payroll column "${wagesColumn}" is not in the header.`);

  const byKey = new Map(bonuses.map((row) => [normaliseName(row.staff), row] as const));
  const used = new Set<string>();
  const unmatchedPayroll: string[] = [];
  const badWages: string[] = [];
  const template = templateColumns(table.header);

  // Sum of the named rows' wages before and after, so a totals row can be
  // recognised (it equals the "before" sum) and rewritten (to the "after" sum).
  let sumBefore = 0;
  let sumAfter = 0;

  const rows = table.rows.map((cells) => {
    const name = cells[nameIndex] ?? "";
    const bonus = nameKeys(name).map((key) => byKey.get(key)).find(Boolean);
    if (bonus) used.add(normaliseName(bonus.staff));
    else unmatchedPayroll.push(name);
    const wage = parseWage(cells[wagesIndex] ?? "");

    if (!template) {
      if (Number.isNaN(wage)) badWages.push(name);
      const total = bonus?.total ?? 0;
      return [
        ...cells,
        money(bonus?.posBonus ?? 0),
        money(bonus?.influencerBonus ?? 0),
        money(bonus?.reviewBonus ?? 0),
        money(total),
        Number.isNaN(wage) ? "" : money(round2(wage + total)),
      ];
    }

    const named = name.trim() !== "";
    if (!bonus) {
      // Nothing to write. A named row still counts towards the totals row.
      if (named && !Number.isNaN(wage)) {
        sumBefore += wage;
        sumAfter += wage;
      }
      return cells;
    }

    const next = [...cells];
    next[template.pos] = money(bonus.posBonus);
    next[template.influencer] = money(bonus.influencerBonus);
    next[template.review] = money(bonus.reviewBonus);

    // What the three cells held before, so a part-filled sheet is adjusted rather than added to twice.
    const held = [template.pos, template.influencer, template.review].map((index) => heldAmount(cells[index]));
    const heldTotal = held.some(Number.isNaN) ? NaN : round2(held.reduce((sum, value) => sum + value, 0));
    if (Number.isNaN(wage) || Number.isNaN(heldTotal)) {
      badWages.push(name);
      return next;
    }
    const gross = round2(wage - heldTotal + bonus.total);
    next[wagesIndex] = money(gross);
    sumBefore += wage;
    sumAfter += gross;
    return next;
  });

  let footerUpdated = false;
  if (template && round2(sumBefore) !== round2(sumAfter)) {
    for (const cells of rows) {
      const unnamed = (cells[nameIndex] ?? "").trim() === "";
      const value = parseWage(cells[wagesIndex] ?? "");
      if (unnamed && !Number.isNaN(value) && Math.abs(value - sumBefore) < 0.005) {
        cells[wagesIndex] = money(round2(sumAfter));
        footerUpdated = true;
      }
    }
  }

  const missing = bonuses.filter((row) => row.total > 0 && !used.has(normaliseName(row.staff))).map((row) => row.staff);
  const changedColumns = template
    ? [template.pos, template.influencer, template.review, wagesIndex].sort((a, b) => a - b)
    : Array.from({ length: BONUS_COLUMNS.length + 1 }, (_, offset) => table.header.length + offset);
  return {
    mode: template ? "template" : "append",
    header: template ? table.header : [...table.header, ...BONUS_COLUMNS, FINAL_WAGE_COLUMN],
    rows,
    matched: used.size,
    missing,
    unmatchedPayroll,
    badWages,
    changedColumns,
    footerUpdated,
  };
}
