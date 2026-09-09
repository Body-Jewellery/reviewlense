> **Historical.** Spec and plan for folding APR into this app as the admin-only Payroll calculation section, with Hemant's decisions of 09 Sep 2026. Copied verbatim into Sentilense on 09 Sep 2026 so the reasoning travels with the code; the standalone `apr` repo is retired (GitHub archive pending, see PLAN.md). Mentions of "ReviewLens" are the name at the time.

---
title: Payroll calculation inside ReviewLens — spec and plan
type: spec
status: draft
date: 2026-09-09
tags:
  - apr
  - reviewlens
  - tish-lyon
  - payroll
description: "Fold APR into ReviewLens as an admin-only 'Payroll calculation' section, identity via the roster (aliases + Shopify names), released as ReviewLens v0.2.0. No code changed yet."
---

# Payroll calculation inside ReviewLens — spec and plan

Status: **Approved 09 Sep 2026 (decisions in §7). Built the same day on ReviewLens branch `payroll`, not yet merged or deployed** — waiting on the Shopify spike (client id/secret in `wallet`). Ledger with evidence: `ReviewLens/PLAN.md`, "Payroll calculation — v0.2.0".
Labels: **Verified** = read/ran this session · **Inferred** · **Assumed** · **Decision needed**.
Supersedes the standalone-app design in `APR/SPEC.md` (07 Sep 2026); the maths, rules and acceptance numbers there still hold.

## 1. Recommendation: develop in ReviewLens, archive APR

| | Standalone APR (today) | Inside ReviewLens (proposed) |
|---|---|---|
| Identity | own mapping table Shopify name → roster name | roster entry gets `shopifyNames`; aliases already there |
| Mentions | HTTP + cookie login to ReviewLens `/api/mentions` | in-process call to the same `rankArtists()` the panel uses |
| Auth, users, sessions | second copy of ReviewLens auth | one login, one admin list |
| Hosting | second Railway service + volume + 11 variables | same service; 4 new variables |
| Releases | two repos to version | one version, one tag |

Going forward: **all work in `ReviewLens`**. `apr` repo: archive on GitHub after the port (`gh repo archive`), keep read-only as the reference for what was ported; delete the local folder once v0.2.0 is live. Plan ledger for the port becomes `ReviewLens/PLAN.md`; decisions go into `docs/PROJECT-STATE.md`; this note stays the human-readable record.

## 2. What exists in ReviewLens that this reuses (Verified, read 09 Sep)

- Sidebar nav is three `nav-item` buttons driven by `activeSection: "overview" | "feed" | "insights"` (`dashboard.tsx:559, 1537–1539`). Sections are one scrolling page; nav scrolls to them.
- Admin gating pattern: `user.role === "admin"` in the client, `requireAdmin()` in `/api/admin/*` routes.
- Roster (`src/lib/artists.ts`): `RosterArtist { name, aliases[], studios[], requireCapital? }`, stored `DATA_DIR/artists.json`, edited from Settings (add alias, scope to studios, capital guard) through `POST /api/admin/artists` actions. `lookupTerms()` folds aliases into canonical names; `matchArtists()` is word-boundary anchored.
- `src/lib/mentions.ts` — `rankArtists(reviews, range, studio)` + `dayRange(from, to)`; the panel and `GET /api/mentions` both use it (shipped 07 Sep, b7055f6).
- Settings (`src/lib/settings.ts`): `topics, sentiment, view, overrides, rewardShortlist, placeIds, tones, reviewPanels, replySignOff`, deep-copied on read, re-cleaned on write.
- `DateField` (custom calendar, `src/components/date-field.tsx`) and `WindowPicker` exist; `downloadCsv()` lives inside `dashboard.tsx` and prefixes cells starting `= + - @` with an apostrophe.
- Dark mode is a `.dark-mode` class on `.app-shell`; every new rule needs a dark variant. Media queries must stay **last** in `globals.css` (CLAUDE.md).
- Release convention: annotated tag with prose release notes (`v0.1.0`, 28 Aug 2026), `package.json` version, `docs/PROJECT-STATE.md` sections, `docs/PROMPT-HISTORY.md` append. Deploy = push `main` → Railway.
- APR (Verified 07 Sep): pure libs `bonus.ts`, `csv.ts`, `payroll.ts`, `shopify.ts`, `day.ts` with an assert self-check pinned to the May/Aug 2026 exports; UI verified at 1440 and 390 px against a stub. https://github.com/moose9200/apr commits 7930cda, 9288346.

## 3. Design

### 3.1 Placement and access

- New nav item **Payroll calculation**, admin only, placed **between Overview and All reviews** (Assumed reading of "above all review" — say if you meant top of the list).
- `activeSection` gains `"payroll"`. When active, the main column renders `<PayrollSection>` **instead of** the review grid and insights, so payroll figures never sit further down a page a member might scroll. Members never see the nav item; the API refuses them anyway.
- No new page route; same `/` shell, same sidebar, same Settings modal.

### 3.2 Identity through the roster ("synonyms")

- `RosterArtist` gains **`shopifyNames?: string[]`** — the staff member's full name(s) exactly as Shopify prints them on POS orders (`"Isabelle Barnes"`). An array because one person can have two Shopify staff records over time.
- Matching is `normaliseName()` (NFKC, single spaces, case-insensitive) on both sides — the same rule the payroll file matcher uses.
- **Suggestions leverage aliases**: an unmapped Shopify name is offered to the roster artist whose `name` *or any alias* equals its first word, and only when that is unique on both sides. Give Izzy the alias `Isabelle` and "Isabelle Barnes" is suggested automatically; "Hannah Rees" and "Hannah Davis" both stay red until a human picks. A suggestion never pays.
- Staff who are not artists (front desk, managers): `settings.payroll.noArtist: string[]` — "decided: no review bonus". Anything neither on a roster entry nor in that list is **undecided**: row tinted red, review bonus 0, named in a warning. Money is never dropped silently.
- Because mention counts come from the same derived reviews as the panel, every roster improvement — a new alias, a blocked venue word, a studio scope, the capital guard — changes the pay figure the same moment it changes the panel.
- Reward shortlist is **not** used (Hemant, 07 Sep: five-star mentions). It stays available as a future "pay on shortlist instead" switch; not built.

### 3.3 Data flow (in-process)

`POST /api/payroll/calc { from, to }` (admin, same-origin):

1. Validate: yyyy-mm-dd both, from ≤ to, ≤ 366 days; `settings.payroll.ratePerMention` set; Shopify configured.
2. Shopify ×2 via ported `lib/shopify.ts` (client-credentials token cached 24 h, one retry on 401; queries unchanged from `APR/SPEC.md §3.2`).
3. Mentions: `rankArtists(deriveReviews(readWorkspace().reviews, roster, settings), dayRange(from, to))` — no HTTP, no cookie.
4. Mapping built from the roster: `{ shopifyName → artist.name }` for every `shopifyNames` entry, plus `noArtist → null`.
5. `computeBonuses()` (ported verbatim): 1% net sales (floored at 0 when negative, warned), 1% |discounts|, five-star × rate; half-up to the penny per component; doubly-claimed artist pays nobody until fixed; unassigned artists and undecided staff listed.
6. Response as APR's: rows, totals, per-source meta, warnings. Nothing persisted.

Payroll CSV step unchanged: parsed and rebuilt **in the browser**; original columns untouched; appends `POS 1%`, `Influencer 1%`, `Review bonus`, `Total bonus`, `Final wage`; download `YYYY-MM-DD_payroll_<from>_<to>.csv`.

### 3.4 Settings

`settings.json` gains
```
payroll: { ratePerMention: number | null, noArtist: string[], columns: { name: string, wages: string } }
```
cleaned like every other key (rate 0–1000 to the penny, names trimmed and bounded, `__proto__` dropped). Edited through the existing `PUT /api/admin/settings` (new `payroll` key) — the rate and the no-artist list are edited **inline in the Payroll section**, not buried in the Settings modal. Roster `shopifyNames` edited through a new `POST /api/admin/artists { action: "shopify", name, shopifyNames }`, next to the alias editor.

### 3.5 Files

| Change | File | Note |
|---|---|---|
| copy verbatim | `src/lib/bonus.ts`, `csv.ts`, `payroll.ts`, `shopify.ts`, `day.ts` | pure; selfcheck blocks ported into `scripts/selfcheck.mts` |
| extend | `src/lib/artists.ts` | `shopifyNames?`, cleaning on write, `mergeSeed` keeps it |
| extend | `src/lib/settings.ts` | `payroll` key + cleaning |
| new | `src/app/api/payroll/calc/route.ts` | admin, force-dynamic |
| extend | `src/app/api/admin/artists/route.ts`, `admin/settings/route.ts` | one action, one key |
| new | `src/components/payroll-section.tsx` (~350 lines) | ported from APR `dashboard.tsx` + `settings-panel.tsx`; uses `DateField`, presets Last month / This month |
| edit (small) | `src/components/dashboard.tsx` | nav button (admin), `"payroll"` in the section union, render switch; `downloadCsv` moved to `src/lib/download.ts` with a `guard` flag |
| extend | `src/app/globals.css` | payroll rules + `.dark-mode` variants, inserted **before** the media queries; ≥44 px targets at 390 px |
| delete | `src/app/api/mentions/route.ts` | no consumer once APR is archived (**Decision needed**, §7) |
| docs | `docs/PROJECT-STATE.md`, `CLAUDE.md`, `.env.example`, `docs/PROMPT-HISTORY.md`, `PLAN.md` | see §5 |

`dashboard.tsx` is 2,200 lines already; the section lives in its own file and the edits to the shell are three lines.

### 3.6 Security

Nav hidden for members; `/api/payroll/*`, the roster `shopify` action and the `payroll` settings key all behind `requireAdmin()` + same-origin; payroll CSV never leaves the browser; Shopify app scope `read_reports` only; client secret in Railway variables only; no secrets in error text.

### 3.7 Environment (Railway, ReviewLens service)

Add `SHOPIFY_STORE=tish-lyon-studios`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_API_VERSION=2026-07`. Staged until **Deploy**. Nothing else changes; `REVIEWLENS_*` variables from the APR design are no longer needed.

## 4. Plan (phases, each gated)

| # | Phase | Gate (evidence) |
|---|---|---|
| 0 | Shopify spike — still the release gate | token `scope` ⊇ `read_reports`; May 2026 influencer query = 6 rows matching the CSV. **Blocked on `wallet set SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET`** |
| 1 | Port libs + selfcheck into ReviewLens | `npm run check` passes with the APR asserts (2,683.93 / 81.15 / mapping rules) |
| 2 | Roster `shopifyNames` + admin action; settings `payroll` key | selfcheck: write/read round-trip keeps the field; alias-based suggestion offers Isabelle Barnes → Izzy once Izzy has alias `Isabelle` |
| 3 | `/api/payroll/calc` | stub run: same totals as APR; member → 403 |
| 4 | Payroll section + nav + CSS (light and dark) | screenshots: admin sees nav item, member does not; 1440 and 390 px; table scrolls inside its box; every control ≥44 px |
| 5 | Docs + version | `package.json` 0.2.0, tag `v0.2.0` with notes, PROJECT-STATE + CLAUDE.md updated, `.env.example` |
| 6 | Deploy | push `main`; 4 variables → Deploy; live calc for May 2026 matches the CSV to the penny; screenshots from the live URL |
| 7 | Archive APR | `gh repo archive moose9200/apr`; vault note updated |

Estimate: one working session for phases 1–5 (the code is ported, not written); phase 6 waits on phase 0.

## 5. Docs to update in ReviewLens

- `docs/PROJECT-STATE.md`: new section **Payroll calculation (Sep 2026)** — sources, the 1% / 1% / rate rule, rounding per component (2,683.93 vs 2,683.95), roster-as-identity, what is not built.
- `CLAUDE.md` "Things that have bitten": scope changes need a reinstall; tokens last 24 h; never round only the total; payroll never touches the server.
- `.env.example`: the four Shopify variables with a one-line pointer to the Dev Dashboard app.
- `PLAN.md`: this plan as a ledger, ticked with evidence.

## 6. Not doing

No database, no saved runs, no scheduling, no xlsx, no per-studio pay scoping, no proration, no reward-shortlist pay, no member access to payroll.

## 7. Decisions (Hemant, 09 Sep 2026)

1. **Nav position: top of the list**, above Overview. Admins only.
2. **Delete `GET /api/mentions`.** Researched: OWASP API Security Top 10 2023, API9 Improper Inventory Management — "Threat agents usually get unauthorized access through old API versions or endpoints left running unpatched", prevention is an inventory plus "retirement strategies" (fetched https://owasp.org/API-Security/editions/2023/en/0xa9-improper-inventory-management/). Once mentions are counted in-process the endpoint has no consumer; keeping it would be exactly the unowned surface API9 describes. The shared `lib/mentions.ts` stays (panel + payroll).
3. **Archive** the `apr` repo after v0.2.0 is live (`gh repo archive moose9200/apr`).
4. **Full UI/UX parity with ReviewLens**: same tokens, components (`DateField`, `window-option`, buttons, `topic` chips), light and dark, 390 px.

### Safe release, so v0.1 stays reachable

- Before merging: tag the current `main` (b7055f6, the last pre-payroll commit) as **`v0.1.1`** — a named rollback point.
- Work on branch `payroll`; merge to `main` only after the gate (tsc / eslint / check / build, screenshots) and the Shopify spike.
- Tag **`v0.2.0`** with release notes; push → Railway auto-deploys.
- Rollback path (Verified, fetched https://docs.railway.com/deployments/deployment-actions): Service → Deployments → ⋯ on the previous deployment → **Rollback**. "A deployment rollback will revert to the previously successful deployment. Both the Docker image and custom variables are restored." Or `git revert` the merge and push. The new section is additive and admin-only, so v0.1 behaviour is untouched for members either way.

### How mention data reaches the payroll (the "pull")

| | Standalone APR (Sep 7) | Inside ReviewLens (v0.2.0) |
|---|---|---|
| Transport | HTTPS: APR signed in with a member account (`POST /api/auth/login` → `reviewlens_user` cookie), then `GET /api/mentions?from&to` | none — a function call in the same process |
| Compute | ReviewLens ran `rankArtists()` over `deriveReviews(workspace.json, roster, settings)` and returned JSON | the route runs the same `rankArtists()` over the same derived reviews |
| Identity | APR's own mapping table | roster `shopifyNames` + `settings.payroll.noArtist` |
| Failure modes | cookie expiry, throttling, two deploys to keep in step | none of those |
