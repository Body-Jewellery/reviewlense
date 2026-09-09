import { isDay } from "./day";

/**
 * Shopify Admin GraphQL, ShopifyQL only.
 *
 * Auth is the client credentials grant of a Dev Dashboard custom app (scope
 * read_reports): a 24-hour token minted from the client id and secret, cached
 * in the process and renewed a minute early. Docs read 07 Sep 2026:
 *   shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant
 *   shopify.dev/docs/api/admin-graphql/latest/queries/shopifyqlQuery
 */

export const INFLUENCER_CODE = "influencer100";

export type Column = { name: string; dataType: string; displayName: string };
export type Row = Record<string, string | number | null>;
export type Table = { columns: Column[]; rows: Row[] };

const store = () => process.env.SHOPIFY_STORE || "";
const apiVersion = () => process.env.SHOPIFY_API_VERSION || "2026-07";
/** The real host, unless SHOPIFY_API_BASE points somewhere else for a local run against a stub. */
const base = () => process.env.SHOPIFY_API_BASE || `https://${store()}.myshopify.com`;

export function shopifyConfigured() {
  return Boolean(store() && process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET);
}

/** Only validated calendar days reach the query text, so there is nothing to inject. */
function range(from: string, to: string) {
  if (!isDay(from) || !isDay(to)) throw new Error("from and to must be yyyy-mm-dd dates.");
  return `SINCE ${from} UNTIL ${to}`;
}

/** The hosted POS commission report, minus its display-only clauses, with the range parameterised. */
export function posNetSalesQuery(from: string, to: string) {
  return [
    "FROM sales",
    "SHOW net_sales",
    "WHERE sales_channel = 'Point of Sale' AND assisting_staff_member_name IS NOT NULL",
    "GROUP BY assisting_staff_member_name",
    range(from, to),
    "ORDER BY net_sales DESC",
    "LIMIT 1000",
  ].join("\n");
}

/** The hosted influencer report. Rows with no staff member come back too and are reported, never paid. */
export function influencerDiscountsQuery(from: string, to: string) {
  return [
    "FROM sales",
    "SHOW discounts",
    `WHERE discount_code CONTAINS '${INFLUENCER_CODE}'`,
    "GROUP BY staff_member_name",
    range(from, to),
    "LIMIT 1000",
  ].join("\n");
}

type TokenCache = { token: string; scope: string; expiresAt: number };
let cache: TokenCache | null = null;

export async function accessToken(force = false): Promise<TokenCache> {
  if (!force && cache && Date.now() < cache.expiresAt - 60_000) return cache;
  const response = await fetch(`${base()}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  const body = (await response.json().catch(() => null)) as
    | { access_token?: string; scope?: string; expires_in?: number; error?: string; error_description?: string }
    | null;
  if (!response.ok || !body?.access_token) {
    throw new Error(`Shopify token request failed (HTTP ${response.status}): ${body?.error_description || body?.error || "no access_token in the response"}.`);
  }
  cache = { token: body.access_token, scope: body.scope || "", expiresAt: Date.now() + (body.expires_in ?? 86_399) * 1000 };
  return cache;
}

const GRAPHQL = `query Report($q: String!) {
  shopifyqlQuery(query: $q) {
    tableData { columns { name dataType displayName } rows }
    parseErrors
  }
}`;

type GraphqlBody = {
  data?: { shopifyqlQuery?: { tableData?: { columns: Column[]; rows: unknown[] } | null; parseErrors?: string[] } | null };
  errors?: { message: string }[];
};

/** Runs one ShopifyQL query. Parse errors and GraphQL errors surface verbatim; nothing is guessed from a broken response. */
export async function shopifyql(query: string): Promise<Table> {
  const run = async (token: string) =>
    fetch(`${base()}/admin/api/${apiVersion()}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({ query: GRAPHQL, variables: { q: query } }),
    });
  let response = await run((await accessToken()).token);
  // A token can be revoked before it expires (the app reinstalled, the secret rotated); one fresh mint, then give up.
  if (response.status === 401) response = await run((await accessToken(true)).token);
  const body = (await response.json().catch(() => null)) as GraphqlBody | null;
  if (!response.ok) throw new Error(`Shopify GraphQL returned HTTP ${response.status}.`);
  if (body?.errors?.length) throw new Error(`Shopify GraphQL: ${body.errors.map((error) => error.message).join("; ")}`);
  const result = body?.data?.shopifyqlQuery;
  if (!result) throw new Error("Shopify returned no shopifyqlQuery result.");
  if (result.parseErrors?.length) throw new Error(`ShopifyQL parse error: ${result.parseErrors.join("; ")}`);
  if (!result.tableData) throw new Error("ShopifyQL returned no table.");
  return normaliseRows(result.tableData);
}

/** The docs show rows as objects keyed by column name; arrays are accepted too and zipped with the columns. */
export function normaliseRows(table: { columns: Column[]; rows: unknown[] }): Table {
  const rows = table.rows.map((row) => {
    if (Array.isArray(row)) return Object.fromEntries(table.columns.map((column, index) => [column.name, (row[index] ?? null) as string | number | null]));
    return (row ?? {}) as Row;
  });
  return { columns: table.columns, rows };
}

/**
 * One (name, amount) per row. A null name is summed apart so the money is
 * reported rather than dropped; a non-numeric amount means the schema moved
 * and stops the run instead of paying on a zero.
 */
export function staffAmounts(table: Table, nameColumn: string, amountColumn: string): { rows: { name: string; amount: number }[]; unattributed: number } {
  const rows: { name: string; amount: number }[] = [];
  let unattributed = 0;
  for (const row of table.rows) {
    const raw = row[amountColumn];
    const amount = raw === null || raw === undefined || raw === "" ? 0 : Number(raw);
    if (!Number.isFinite(amount)) throw new Error(`Shopify returned a non-numeric ${amountColumn}: ${String(raw)}`);
    const name = String(row[nameColumn] ?? "").trim();
    if (!name) {
      unattributed += amount;
      continue;
    }
    rows.push({ name, amount });
  }
  return { rows, unattributed };
}
