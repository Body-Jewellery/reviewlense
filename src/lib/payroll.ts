import type { BonusRow } from "./bonus";
import { normaliseName, round2 } from "./bonus";
import type { CsvTable } from "./csv";

/**
 * Applies calculated bonuses to the payroll CSV. Runs in the browser, so the
 * payroll never reaches the server.
 *
 * Every original cell is passed through untouched; the bonus columns and the
 * final wage are appended. The original wage column is never edited, so the
 * file stays comparable with what the payroll system produced.
 */

export const BONUS_COLUMNS = ["POS 1%", "Influencer 1%", "Review bonus", "Total bonus"] as const;
export const FINAL_WAGE_COLUMN = "Final wage";

export type PayrollOutput = {
  header: string[];
  rows: string[][];
  /** Payroll rows that found a bonus row. */
  matched: number;
  /** Staff with a bonus but no payroll row - money that would otherwise be lost. */
  missing: string[];
  /** Payroll rows with no bonus row; they get 0 and are listed for the eye. */
  unmatchedPayroll: string[];
  /** Payroll rows whose wage cell did not read as a number; their final wage is left blank. */
  badWages: string[];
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

export function applyBonuses(table: CsvTable, nameColumn: string, wagesColumn: string, bonuses: BonusRow[]): PayrollOutput {
  const nameIndex = table.header.indexOf(nameColumn);
  const wagesIndex = table.header.indexOf(wagesColumn);
  if (nameIndex === -1) throw new Error(`Payroll column "${nameColumn}" is not in the header.`);
  if (wagesIndex === -1) throw new Error(`Payroll column "${wagesColumn}" is not in the header.`);

  const byKey = new Map(bonuses.map((row) => [normaliseName(row.staff), row] as const));
  const used = new Set<string>();
  const unmatchedPayroll: string[] = [];
  const badWages: string[] = [];

  const rows = table.rows.map((cells) => {
    const name = cells[nameIndex] ?? "";
    const bonus = nameKeys(name).map((key) => byKey.get(key)).find(Boolean);
    if (bonus) used.add(normaliseName(bonus.staff));
    else unmatchedPayroll.push(name);
    const wage = parseWage(cells[wagesIndex] ?? "");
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
  });

  const missing = bonuses.filter((row) => row.total > 0 && !used.has(normaliseName(row.staff))).map((row) => row.staff);
  return {
    header: [...table.header, ...BONUS_COLUMNS, FINAL_WAGE_COLUMN],
    rows,
    matched: used.size,
    missing,
    unmatchedPayroll,
    badWages,
  };
}
