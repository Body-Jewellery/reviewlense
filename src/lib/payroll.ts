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
 *   Review. The wages column ("Total Gross") is then recomputed as the SUM of
 *   the paid columns the sheet has - Total Basic Pay + Bonus + Commission +
 *   Influencer + Review + Total Holiday Pay Gross + Travel Allowance - so a
 *   Total Gross that was stale on the way in (a row copied from another
 *   employee's) does not survive. Salary stands in for Total Basic Pay only when
 *   that cell is blank (hourly staff have Rate x Hours there and a blank Salary;
 *   salaried staff the reverse) and is never added on top of it. Statutory Sick
 *   Days is a count of days, not money. A sheet with the three bonus columns but no
 *   Total Basic Pay cannot be summed, so its wages column is moved by the
 *   difference between what the three cells held and what they hold now.
 *   Nothing is appended. A row with no name whose wages cell equalled the sum
 *   of the named rows is a totals row and is rewritten to the new sum; any
 *   other unnamed row is left.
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
/** Paid columns that make up Total Gross alongside the three bonuses, when the sheet has them. */
export const PAID_COLUMNS = ["Total Basic Pay", "Bonus", "Total Holiday Pay Gross", "Travel Allowance"] as const;
/** Stands in for Total Basic Pay when that cell is blank (salaried staff); never added on top of it. */
export const SALARY_COLUMN = "Salary";

export type PayrollOutput = {
  mode: "template" | "append";
  /** Template mode: "sum" of the paid columns when Total Basic Pay exists, else "delta" (wages moved by the bonus change). Append mode: null. */
  grossFormula: "sum" | "delta" | null;
  header: string[];
  rows: string[][];
  /** Payroll rows that found a bonus row. */
  matched: number;
  /** Staff with a bonus but no payroll row - money that would otherwise be lost. */
  missing: string[];
  /** Payroll rows with no bonus row; they are listed for the eye. */
  unmatchedPayroll: string[];
  /** Payroll rows whose pay cells did not read as numbers: append mode leaves the final wage blank, template mode leaves the wages cell as it was. */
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

/** Indexes of the template columns (-1 for an absent paid column), or null when the sheet lacks any of the three bonus columns. */
export function templateColumns(header: string[]) {
  const find = (name: string) => header.findIndex((heading) => headingKey(heading) === name.toLowerCase());
  const pos = find(TEMPLATE_COLUMNS.pos);
  const influencer = find(TEMPLATE_COLUMNS.influencer);
  const review = find(TEMPLATE_COLUMNS.review);
  if (pos === -1 || influencer === -1 || review === -1) return null;
  const [basic, bonus, holiday, travel] = PAID_COLUMNS.map(find);
  return { pos, influencer, review, basic, bonus, holiday, travel, salary: find(SALARY_COLUMN) };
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
  const sums = template !== null && template.basic > -1;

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

    let gross: number;
    if (sums) {
      // Total Gross = the paid columns the sheet has + the three bonuses just written.
      // Basic pay is Total Basic Pay when it holds a number (hourly staff: Rate x
      // Hours), otherwise Salary (salaried staff) - never both, or a salaried
      // person whose Basic already equals their Salary would be paid twice.
      const basicCell = (cells[template.basic] ?? "").trim();
      const basic = basicCell === "" && template.salary > -1 ? heldAmount(cells[template.salary]) : heldAmount(cells[template.basic]);
      const paid = [basic, ...[template.bonus, template.holiday, template.travel].filter((index) => index > -1).map((index) => heldAmount(cells[index]))];
      if (paid.some(Number.isNaN)) {
        badWages.push(name);
        return next;
      }
      gross = round2(paid.reduce((sum, value) => sum + value, 0) + bonus.total);
    } else {
      // No Total Basic Pay to sum from: move the wages cell by the change in the three cells, so a part-filled sheet is adjusted, never added to twice.
      const held = [template.pos, template.influencer, template.review].map((index) => heldAmount(cells[index]));
      const heldTotal = held.some(Number.isNaN) ? NaN : round2(held.reduce((sum, value) => sum + value, 0));
      if (Number.isNaN(wage) || Number.isNaN(heldTotal)) {
        badWages.push(name);
        return next;
      }
      gross = round2(wage - heldTotal + bonus.total);
    }
    next[wagesIndex] = money(gross);
    if (!Number.isNaN(wage)) sumBefore += wage;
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
    grossFormula: template ? (sums ? "sum" : "delta") : null,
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
