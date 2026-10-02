# Sentilense — project state

Current as of **v0.3.0**, 09 September 2026. Read this before changing anything;
it records decisions whose reasoning is not visible in the code.

## What it is

Internal review dashboard for **Tish Lyon**, a five-branch piercing studio.
Live at `reviewlens-production-be04.up.railway.app` (generated domain, predates the
rename), deployed from `main` on
Railway. Next.js 16, plain CSS, no UI framework. Data is JSON files on a Railway
volume at `/data` — no database.

Five branches, all inside John Lewis stores, each with its own verified Google
Business Profile: Oxford Street, Liverpool, Bluewater, Trafford, Edinburgh.
479 reviews at last full sync.

## Review sources, in precedence order

`business-profile` > `apify` > `places` > `demo`. A sync may never overwrite
stored data with a weaker source.

- **business-profile** — Google Business Profile API v4. Blocked on a manual
  Google allowlist approval, case `3-6784000041785`, submitted 27 Aug 2026.
  When it clears it outranks Apify and takes over with no config change.
- **apify** — `compass~google-maps-reviews-scraper`. What is actually running.
  Needs no Google approval. Bills per review returned.
- **places** — Google Places API. Hard cap of 5 reviews per location, no
  pagination. Preview fallback only.
- **demo** — fabricated fixtures. Only reachable when nothing else is
  configured, and guarded so it cannot overwrite real data.

## Decisions that are not obvious from the code

- **Any member may sync (v0.2.1, 09 Sep 2026).** Owner's instruction: "I want
  all the users to be able to sync reviews, not just the admin". Before, humans
  needed the admin role and members could only issue the single-branch Refresh
  replies. The money guards did not move: SYNC_PAUSED, the monthly review
  budget, the projected-size gate and the one-paid-run lock are server side and
  apply to admins, members and the cron job alike. Members see a plain "bills
  Apify per review" note in the footer; the cost figures stay admin-only.

- **Syncs are incremental.** A routine sync asks Apify only for reviews newer
  than the last successful run, minus a 48h overlap. Apify bills per row
  returned, so asking for the full history every time was the entire cost
  problem. `sync-usage.json` on the volume holds `lastSuccessAt`; **lose that
  file and every sync refetches all 479 reviews and bills for them**.
- **A new studio backfills itself on the next sync (v0.3.6, 02 Oct 2026).** A
  routine sync asks every studio only for reviews since the last success, so a
  studio added in Settings never got its back catalogue (Leicester). Now a
  routine run also does one full-history run for any configured studio with no
  stored review (matched by name or by the Place ID in each review's Maps link).
  Its ceiling is charged to the projected-size gate up front, both runs share the
  one-paid-run lock, and each gets its own ledger entry. Saving a studio still
  never spends; the pull waits for Sync now or the weekly tick.
- **Cost gates are server side**, not in the client, so they apply to the
  scheduled job, a dashboard click and a stray request alike: `SYNC_PAUSED`,
  `APIFY_MONTHLY_REVIEW_BUDGET`, `SYNC_MIN_INTERVAL_HOURS` (default 168).
- **The cron ticks daily but the server decides.** A refused tick makes no
  Apify call and costs nothing. Frequency is a Railway variable, not a workflow
  edit.
- **All dates resolve in Europe/London** (`src/lib/time.ts`). Users are all in
  the UK and review timestamps are stored as UTC. Formatting happens both on the
  server (Railway runs UTC) and in the browser, so without an explicit zone the
  two disagreed by a day either side of midnight under BST.
- **Media queries must stay last in `globals.css`.** Its selectors share
  specificity with the base rules, so a media query placed above them silently
  loses. This has caused two separate layout bugs.
- **Sentiment trusts the star rating over the text** where a rating exists; the
  word lists only decide 3-star and unrated reviews. Negation is handled with a
  four-token window.
- **Artist mentions are matched against a roster, not parsed out of grammar.**
  `src/lib/artists.ts` holds the gazetteer; the roster (admin-managed, stored at
  `DATA_DIR/artists.json`) decides who is an artist and the discovery heuristics
  only ever *propose* names for confirmation. That split is deliberate: every
  branch sits inside a John Lewis, so a broadened regex reports the venue and the
  branch as top performers. Aliases canonicalise spellings, or one person splits
  across several leaderboard rows. Similarity ranks candidates but never decides
  identity - Holly and Molly score 0.75 at the same studio and are different
  people.
- **`ADMIN_PASSWORD` is authoritative** for every address in `ADMIN_EMAILS` and
  rotates them all at once. There is no per-admin password.
- **No self-service password reset.** The domain's mail is Microsoft 365, which
  has retired SMTP basic auth; the remaining routes need Graph OAuth or DNS
  changes on the live business domain. Judged not worth it at five staff. Admins
  reset member passwords from Settings.

## Verification

`npx tsc --noEmit` · `npx eslint src scripts` · `npm run check` · `npm run build`.
`npm run check` is a plain assert script, no framework. It pins the money and
data-loss paths: artist extraction (all four reported reviews verbatim, aliases,
and negative cases for the venue and the business), source precedence, review merge, the budget gate matrix,
UK/DST date boundaries, sentiment regressions taken from real reviews, and admin
password rotation.

## Owner-controlled settings (03 Sep 2026)

Three things that decide what every KPI says used to be constants in source and
are now files on the volume, editable in Settings:

- `artists.json` - the roster. Who counts as an artist, plus `blocked` (names
  rejected as staff) and `distinctPairs` (pairs judged to be two different
  people). Both exist for the same reason: suggestions are recomputed from the
  roster on every read, so a rejection that is not stored is a rejection that
  gets asked again forever. Holly and Molly score 0.75 and are two people; the
  panel used to offer them on every single load.
- `settings.json` - topic rules, the sentiment star thresholds, per-review
  sentiment overrides, and the shared reward shortlist.

Both readers `structuredClone` their seed. That is not tidiness: they used to
hand out the module-level default object itself, and the admin routes mutate what
they are given in place, so on a fresh deploy the first edit rewrote the seed
inside the running process and "reset to defaults" reset to the corrupted copy.

Every route that reads these files is `force-dynamic`. A cached GET would show an
owner a stale dashboard straight after their own edit.

Cost figures come from Apify, not from a constant. `usageTotalUsd` on the run
object is what was actually charged; `COST_PER_1K` is a labelled fallback and the
UI says which one a number came from. The listed rate is $0.30/1k, not the $0.40
that was assumed for weeks.

`PLAN.md` holds the full 03 Sep audit: 143 findings, 78 closed with evidence, 65
open and named.

## Payroll calculation (Sep 2026, v0.2.0)

An admin-only section, first in the sidebar. For one inclusive London date
range it pays each Shopify staff member 1% of POS net sales + 1% of the
`influencer100` discounts they gave + a rate per five-star review naming their
roster artist, then writes those bonuses into the payroll CSV: into its
Commission / Influencer / Review columns when the sheet has them (v0.3.1, the
owner's own template; Total Gross is recomputed as Total Basic Pay + Bonus +
Commission + Influencer + Review + Total Holiday Pay Gross + Travel Allowance,
Salary standing in for a blank Total Basic Pay, and nothing is appended),
otherwise appended with a **Final wage**. It started as a separate app
(`apr`, retired; GitHub archive pending Hemant's go) and was folded in so that
identity has one home. Its spec, preflight ledger and README, and the spec for
the port, are kept verbatim under `docs/apr/`; every instruction given for it is
in `docs/PROMPT-HISTORY.md` Part 2.

- **Shopify** is read through ShopifyQL (`shopifyqlQuery`, API 2026-07, scope
  `read_reports`) with a Dev Dashboard custom app's client credentials; tokens
  last 24 h and are minted on demand. Variables: `SHOPIFY_STORE`,
  `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_API_VERSION`.
- **Mentions** are counted in-process by the same `rankArtists()` as the "Most
  mentioned artists" panel, over the same derived reviews, so a roster change
  moves both numbers at once. The HTTP `GET /api/mentions` that briefly existed
  for the standalone app was removed: no consumer, and OWASP API9:2023 says
  retire what nothing calls.
- **Who is who** is on the roster: `RosterArtist.shopifyNames` holds the full
  name Shopify prints; `settings.payroll.noArtist` holds staff who are not
  artists. Anything else is undecided - flagged red, paid no review bonus, named
  in a warning. Suggestions use roster names *and aliases*, and only where the
  first name is unambiguous. Two staff on one artist pays neither.
- **Rounding** is per component, per person, half-up to the penny. For the Aug
  2026 export the per-person POS bonuses sum to £2,683.93 against £2,683.95 for
  1% of the grand total; the per-person figure is paid. Both are asserted.
- **The payroll CSV never reaches the server.** It is parsed and rebuilt in the
  browser; original cells are byte-identical in the output.
- Not built: saved runs, scheduling, xlsx, per-studio pay, paying on the reward
  shortlist.

## Open items

1. **Google case `3-6784000041785`.** When approved: enable the v4 API, add the
   three `GOOGLE_*` variables, publish the OAuth consent screen, connect in
   Settings. Then `APIFY_TOKEN` can be dropped.
2. **Railway plan.** Was on trial credit. If it lapses the service stops and the
   volume goes with it, taking reviews and logins.
3. **Known gaps.** No forgot-password hint on the login page; no self-service
   password change. The reward shortlist is now shared server-side, so that gap
   is closed. Login lockout is still per-email and in-process, so a restart
   clears it. The default landing view is still hardcoded to Priority, which
   structurally excludes every 1- and 2-star review - it needs a decision on
   what the default should be, not a guess.

## History

- **09 Sep 2026 — renamed ReviewLens → Sentilense (v0.3.0).** Code, docs, cookies (`sentilense_user`, `sentilense_google_*`), localStorage keys, CSV filenames, the GitHub repo (`moose9200/Sentilense`, full history) and the local folder. Everyone signs in once more; per-browser theme and time-window preferences reset once. `docs/PROMPT-HISTORY.md` keeps the old name as a verbatim record. The Railway service (volume, variables) is unchanged; its generated domain still carries the old name until a new one is generated or a custom domain is added.

`docs/PROMPT-HISTORY.md` — every instruction from the build, verbatim, in order.
