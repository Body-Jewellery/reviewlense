@AGENTS.md

# Sentilense

Internal review dashboard for Tish Lyon, a five-branch piercing studio. Live on
Railway at `reviewlens-production-be04.up.railway.app` (generated domain, predates the
rename), deployed from `main`.

**Read `docs/PROJECT-STATE.md` before changing anything.** It records the
decisions whose reasoning is not visible in the code — why syncs are
incremental, why the cost gates sit server side, why every date resolves in
Europe/London, and what is still open.

`docs/PROMPT-HISTORY.md` holds every instruction from the build, verbatim and in
order. Read it when you need the reasoning behind a specific past change; it is
long, so do not load it wholesale unless the question calls for it. Part 2 of it
(prompts 53 onwards) covers the payroll section and the rename; `docs/apr/` holds
the standalone APR spec, ledger and README that the payroll section grew out of.

## Before you claim anything works

Run all four, and quote the output rather than asserting:

```
npx tsc --noEmit && npx eslint src scripts && npm run check && npm run build
```

`npm run check` is an assert-based self-check with no framework. It guards the
paths that lose data or spend money. Add to it when you touch those.

## Things that have bitten before

- Apify bills per review **returned**, so cost is controlled by asking for
  fewer, never by discarding after the fact.
- `sync-usage.json` on the `/data` volume holds `lastSuccessAt`. Lose it and the
  next sync refetches the entire history and bills for it.
- Media queries must stay **last** in `globals.css`; they share specificity with
  the base rules and silently lose if placed above them.
- Review timestamps are UTC and are rendered on both server and client. Always
  go through `src/lib/time.ts`. `toISOString().slice(0, 10)` is the UTC day, not
  the London one - use `dayKeyFor`.
- `` written singly inside a template literal is the **U+0008 backspace**
  character, not a word boundary. Every `new RegExp(\`...\`)` needs `\b`.
  This shipped once and made the Settings evidence panel show excerpts that did
  not contain the name being proposed.
- `readRoster()` and `readSettings()` return a deep copy of their seed. The admin
  routes mutate what they are handed, and returning the module-level default let
  the first edit on a fresh deploy rewrite it for the whole process.
- Routes that read `/data` files are `force-dynamic`. Without it a cached GET
  shows the owner a stale dashboard after their own edit.
- Cost figures come from Apify's `usageTotalUsd`, not from a rate constant. If you
  show an estimate, label it as one.
- This Next version renames `middleware` to **`proxy`**. `middleware.ts` silently
  does nothing - the default-deny guard is `src/proxy.ts`.
- Payroll (v0.2.0): bonuses are rounded **per component, per person**, half-up
  to the penny. For the Aug 2026 export the per-person POS bonuses sum to
  £2,683.93 while 1% of the grand total is £2,683.95; the per-person figure is
  what a payroll clerk can check line by line and is what gets paid. Both are
  asserted in the self-check - do not "fix" the 2p.
- Payroll: a Shopify name that is undecided is **flagged, never zeroed
  silently**; two staff mapped to one artist pays neither until fixed. The
  mapping lives on the roster (`shopifyNames`) - there is no second identity table.
- Shopify tokens come from the client credentials grant and last 24 hours;
  releasing a new app version in the Dev Dashboard does NOT push new scopes to
  the store - the app has to be installed again.
- Every CSV download goes through `downloadText`, which prefixes the UTF-8
  byte-order mark. Without it Excel on Windows reads the file as ANSI and shows
  "£" as "Â£" (09 Sep 2026, the first real payroll export). `parseCsv` strips
  the mark on the way back in.
- The payroll CSV is parsed and rebuilt in the browser. Nothing about it may be
  posted to the server. Every cell the step did not write comes back
  byte-identical. A sheet with Commission / Influencer / Review columns is filled
  in place (v0.3.1: those three cells plus the wages column, and a totals row
  only if it provably equalled the column sum). Total Gross is the SUM of the paid
  columns - Total Basic Pay + Bonus + Commission + Influencer + Review + Total
  Holiday Pay Gross + Travel Allowance (v0.3.4) - never the old Total Gross moved
  by the bonus, because a row copied from another employee carries a stale one.
  Salary stands in for a blank Total Basic Pay (salaried staff) and is never added
  on top of it; Statutory Sick Days is a count. Any other sheet gets the bonus
  columns appended. The CSV formula guard in `downloadCsv` is for public review
  text, not for that file.
