> **Historical.** README of the standalone APR tool. Copied verbatim into Sentilense on 09 Sep 2026 so the reasoning travels with the code; the standalone `apr` repo is retired (GitHub archive pending, see PLAN.md). Mentions of "ReviewLens" are the name at the time.

# APR — Artist Payroll Rewards

Private dashboard for Tish Lyon. Pick one date range; APR reads three sources and works out what each artist is owed on top of their wage:

| Component | Source | Rule |
|---|---|---|
| POS commission | Shopify, ShopifyQL `sales` | 1% of net sales per assisting staff member |
| Influencer commission | Shopify, ShopifyQL `sales` | 1% of the `influencer100` discounts they gave (the sign is dropped) |
| Review bonus | [ReviewLens](https://github.com/moose9200/ReviewLens) `GET /api/mentions` | five-star reviews naming their roster artist × the rate set in Settings |

Then upload the payroll CSV. APR appends `POS 1%`, `Influencer 1%`, `Review bonus`, `Total bonus` and a new `Final wage` column, and downloads a new file. The original columns are untouched and the original file is never overwritten. **The payroll CSV is parsed in the browser and never uploaded to the server.**

Architecture and the reasoning behind it: `SPEC.md`. Acceptance targets, fetched sources and the evidence log: `PLAN.md`.

## Before you claim anything works

Run all four and quote the output rather than asserting:

```
npx tsc --noEmit && npx eslint src scripts && npm run check && npm run build
```

`npm run check` is an assert-based self-check with no framework. It pins the money path: the bonus maths against the real May and August 2026 Shopify exports, the CSV parser, applying bonuses to a payroll file, and the exact ShopifyQL text that gets sent. Add to it when you touch those.

## Things that will bite

- **Rounding is per component, half-up to the penny.** For the August 2026 export the per-person POS bonuses sum to £2,683.93 while 1% of the grand total is £2,683.95. The per-person figure is the one a payroll clerk can check line by line, so it is the one that is paid. Both numbers are asserted in the self-check.
- **Shopify names staff in full; ReviewLens knows first names.** "Isabelle Barnes" is "Izzy" on the roster, and "Hannah Rees" and "Hannah Davis" share a first name. The mapping in Settings is confirmed by a human. Suggestions are only offered where the first name is unambiguous on both sides, and two staff mapped to one artist pays **neither** until it is fixed.
- **Unmapped is not zero.** A staff member with no mapping decision is flagged in red and warned about; an artist with five-star mentions that nobody claims is listed too. Money is never silently dropped.
- **Dates are London calendar days, inclusive at both ends.** ShopifyQL's `UNTIL` is inclusive; ReviewLens resolves the same range through `zonedDayStart`/`zonedDayEnd`. Railway runs UTC, so never use `toISOString().slice(0, 10)` for a day.
- **Shopify tokens last 24 hours.** They are minted by the client credentials grant from the app's client id and secret, cached in the process, renewed a minute early, and re-minted once on a 401.
- **Scope changes need a reinstall.** Releasing a new version in the Dev Dashboard does not push the new scopes to the store; install the app again (Dev Dashboard → the app → Install app).
- `SESSION_SECRET` must be at least 24 characters in any deployed environment or the app refuses to start. It signs the login cookie.
- This Next version renames `middleware` to **`proxy`**. `middleware.ts` silently does nothing; the default-deny guard is `src/proxy.ts`.

## Run locally

```bash
cp .env.example .env.local   # fill in the Shopify and ReviewLens values
npm install
npm run dev
```

`DATA_DIR` defaults to `.data` locally. `SHOPIFY_API_BASE` overrides the Shopify host, which is only useful for pointing a local run at a stub.

## Deployment

Railway, deployed from `main`, `railway.json` builds with Nixpacks. Attach a volume mounted at `/data` and set `DATA_DIR=/data`; `settings.json` (the rate, the name mapping, the remembered payroll columns) and `users.json` live there. Variable edits in Railway are staged until you press Deploy.

Required variables: `ADMIN_EMAILS`, `ADMIN_PASSWORD`, `SESSION_SECRET`, `DATA_DIR`, `SHOPIFY_STORE`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_API_VERSION`, `REVIEWLENS_URL`, `REVIEWLENS_EMAIL`, `REVIEWLENS_PASSWORD`.

## Access control

Same scheme as ReviewLens. `ADMIN_PASSWORD` is authoritative for every address in `ADMIN_EMAILS` and rotates them all at once. Admins invite members from Settings; members can calculate and build the payroll file, but only admins change the rate, the mapping or the user list. Every route is default-deny through `src/proxy.ts` and verifies the signed cookie again in the route.
