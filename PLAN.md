# Deep audit — fabricated logic and un-owned judgement

Requested 03 Sep 2026: *"make sure there no made up logics, everything must be
data backed and allow user to make decesion instead hardcoding them, and fix all
the known issues"*.

Four read-only auditors swept money, auth, classification and UI: **131
findings**. Fix order was the house rule — security → money/data → UI. Every ID
appears in the closure table at the bottom with a status; nothing is reported
closed without evidence.

## What "made up" means here

The trigger was four artist aliases — `Izzie`, `Izzi`, `Issy`, `Hanna` — shipped
in the seed roster that occur in **zero** reviews. I invented plausible spellings
and presented them as evidence. Three distinct defects came out of that:

- **(A) Fabricated fact.** A value asserting something about the data that was
  never measured.
- **(B) Un-owned judgement.** A rule a reasonable owner would want to change,
  baked into source with no env var and no Settings control.
- **(C) Fabricated *evidence*.** A screen that exists so the owner can judge, but
  which shows something that is not proof. `excerptAround` was this, and it is
  the worst of the three because it is convincing.

Not every uncited list is fabrication, and the audit keeps that distinction
rather than deleting for purity. A sentiment lexicon is *prospective* —
"horrible" is a real English negative word, so listing it is reasonable even
though it never appears in these 465 reviews. An alias for a named member of
staff is a *claim about that person*: it is either in the corpus or invented.

## Evidence base

Measurements run against the live 496-review export (465 with text) pulled from
production, not the 22-row demo fixture. Corpus size reconciled: **496 reviews,
465 texted, 5 branches**. `PROJECT-STATE.md` said 479 and the self-check assumed
477 — both stale, both corrected.

---

## Closed

### Security

| ID | Was | Evidence |
|---|---|---|
| S1+S2 | The cookie key derivation existed **twice**, with the same hardcoded `development-only-change-me` fallback. Only the app-auth copy refused it in production; the google-auth copy had **no guard at all** — and that key AES-encrypts the Google OAuth refresh token. | Collapsed into `src/lib/session-key.ts`: one derivation, one guard, ≥24 chars required. No longer trusts `NODE_ENV` alone, which Next preserves if explicitly set — any deployed environment now demands a real secret. Zero references to the fallback remain outside that file. |
| S4 | Sessions survived a password change, so an admin reset left a stolen 30-day cookie working. | `passwordChangedAt`, stamped by `setCredential` — deliberately the *only* credential writer, because four call sites set `hash` and one missed stamp reopens the hole. Checked in `appUser()`. Pinned. |
| S9 | No security headers at all on a cookie-authenticated app. | HSTS, `X-Frame-Options: DENY`, nosniff, Referrer-Policy, Permissions-Policy and a CSP, all verified served. **A first attempt at `script-src 'self'` broke hydration outright** — caught by rendering, not by reading the header back. Trade-off now stated in `next.config.ts`. |
| S10 | No `middleware.ts`, so ten routes hand-rolled ten guards and a new route was public until someone remembered. | `src/proxy.ts` — default-deny, allow-list. Note the filename: in this Next version `middleware` is deprecated and renamed to `proxy`, so `middleware.ts` would have silently done nothing. Verified: `/api/data` 401, `/` 307 → `/login`, `/login` 200. |
| S11 | `APIFY_TOKEN` travelled in the URL query string, where every proxy logs it. A failed call's raw response body was persisted and served to **every** signed-in member. | Bearer header; `errors` now admin-only in `/api/data`. |
| S21 | `npm run check` had **zero** coverage of cookie signing, tamper rejection, session expiry or role guards — the exact paths `CLAUDE.md` says to pin. | Added: sign/verify round-trip, re-written payload rejected, wrong signature rejected, cookie flags, and the session/maxAge relationship. |
| C3 | `maxAge: 60 * 60 * 24 * 30` copied into three routes beside the constant — four edits to shorten a session. | One `sessionCookieOptions()`; `SESSION_MAX_AGE_DAYS` overridable. Zero literals left. |

### Money and data

| ID | Was | Evidence |
|---|---|---|
| M1+M4 | `COST_PER_1K = 0.4` — a number I invented. Every cost on screen was ~33% too high. | Apify's own listing says **"from $0.30 / 1,000 scraped reviews"**, pay-per-event (fetched 03 Sep 2026). The fallback is now that, and the real authority is read back per run: `usageTotalUsd`, which Apify documents as *"Total cost in USD for this run. Represents what you actually pay"*. Stored in `history[].costUsd`; the UI says when a figure is measured versus estimated. |
| M2+U11 | The resync dialog said *"roughly $0.20"* — a frozen snapshot, never recomputed, quoting the stored count rather than what the run could return. | Both numbers now come from the server: the rate from Apify, the ceiling from `APIFY_BACKFILL_MAX × branches`. |
| M3 | The footer said *"$X Apify credit left"*. Apify's docs for that endpoint say it *"does not report prepaid credit balance"* — it is headroom under a spend cap. | Relabelled "left under your Apify spend cap", with a distinct message when no cap is set. |
| M5 | The budget gate compared spend-so-far only, so at 19,999/20,000 a 25,000-row backfill still passed. | `projectedReviews` counts against the cap before the spend. Pinned: 19,999 + 25,000 → 429. |
| M6 | A run that billed and then broke in transit recorded `fetched: 0`, so real spend went uncounted. Apify's docs: *"If the connection breaks, you will not receive any information about the run and its status."* | The run is looked up after every attempt, success or failure. The budget is charged for what Apify processed; `lastSuccessAt` deliberately does **not** advance, or those reviews would never be fetched again. Both pinned. |
| M7+M8+M12 | Both ledger timestamps and `history` failed **open** — and `M8` failed open to the most expensive option, the full history. | Normalised to null in `readLedger`, so callers decide deliberately. Corrupt `lastRunAt`, `lastSuccessAt` and a string `history` all pinned. |
| M9 | `DATA_DIR` unvalidated across four `|| ".data"` fallbacks. Unset, or volume unmounted, and the ledger writes inside the container — gone on the next redeploy, taking `lastSuccessAt` with it. | `dataDirProblem()` refuses to sync (503) in a deployed environment when `DATA_DIR` is unset or unwritable. |
| M10 | No lock: two clicks that both cleared the gate both started paid runs. | In-flight guard, 409 on the second. Ceiling stated in a `ponytail:` comment — in-process only, fine for one instance. |
| M13 | `run.reviews < 200` was an invented definition of "incremental", and broken: the routine ceiling is 250, so the price vanished from the footer exactly when syncs got big. | Derived from the real per-place cap. |
| M14+M16+M15 | `|| 20000` triplicated; `HISTORY_LIMIT` and the run timeout fixed. | One `monthlyBudget()`; both now env-overridable. |
| M18+M19 | The self-check **pinned the invented rate**, so the money path's own guard defended the wrong number. | Corrected to 0.30 with the citation, and to the reconciled 496-review corpus. |
| L34+L36 | Demo data was reachable in production — `canReplace("demo", …)` passes whenever the store is empty, which is exactly the lost-volume case. It then persisted **five invented staff** into the roster suggestion pipeline and overwrote branch counts and averages with fabricated figures indistinguishable from Google's. | Refused outright in any deployed environment; returns a 502 naming the real cause instead. |
| L38 | The pre-sync preview card was branded **"Isha Body Jewellery"** — a different business — with topics the classifier never emits and a hardcoded artist. | Deleted. It existed to stop empty panels looking broken, which is a zero-data problem, now fixed as one. |
| **new** | **Both readers handed out their module-level default object for mutation.** On a fresh deploy — before any file exists — the first topic or artist edit rewrote the seed inside the running process, and "reset to defaults" reset to the corrupted copy. Ten in-place mutation sites across two routes. | Found while chasing a stale response I had wrongly blamed on caching; the restart that "fixed" it was really just clearing process memory. `readSettings`/`readRoster` now `structuredClone`. Verified live: delete → reset restores → add → rename → reset, with no restart. Pinned, including nested aliases and studios. |
| **new** | `/api/data` and the admin GETs derive from mutable files on the volume, and a cached GET would show an owner a stale dashboard after their own edit. | `force-dynamic` on all seven. Correct on its own merits — and the comment says plainly that it was *not* what fixed the bug above. |

### Classification — made-up logic

| ID | Was | Evidence |
|---|---|---|
| L17 | **(C)** `excerptAround` built its regex as `` `\b…\b` `` in a template literal, where `\b` is **U+0008 backspace**. `search()` returned −1 for every review, so the "evidence" in the Settings panel was always the first 180 characters and need not contain the proposed name. | `re.source.charCodeAt(0) === 8`. Swept the class: 7 template-literal regexes repo-wide, this the only single-escaped one. Now 24/24 suggestion excerpts contain their name; before, 0 could be relied on. Both the instance and the class are pinned. |
| L24 | The ambiguous-name capitalisation check tested the **owner's typed spelling**, so a roster row saved as `rose` could never match `Rose was lovely` — a permanent zero, no error shown. | Matches case-insensitively, then tests the matched text. `rose` → matches `Rose was lovely`, still rejects `the prices rose`. |
| L15 | `NAME = [A-Z][a-z]{1,14}` mangled real names. `Mary-Ann` (Oxford Street) was proposed as **`Ann`**, a fragment; `MariAnn` (Liverpool) as **nothing**. One person invisible at one branch, misspelt at the other, unreachable at any threshold. | Extended to the two compound forms the corpus actually contains. Apostrophe forms deliberately **not** added — none occur, and inventing for absent cases is how the fake aliases got in. Segment-wise blocking added so `Thank-you` cannot pass a list containing `thank`. |
| L5 | Sentence punctuation was not a clause boundary and the tokenizer stripped it, so "No" reached across a full stop: *"No problems. Rude staff."* scored **Neutral**. | Punctuation kept as its own token. Both examples now Negative; `but` still releases a negation. |
| **mine** | The tokenizer was `/[a-z']+/g`, so the typographic apostrophe U+2019 split `wasn’t` into `wasn` + `t` and the negator vanished — `couldn’t recommend` counted as praise. **75 of 465 reviews** contain U+2019, 36 inside a negator; signal counts change in **19**. | Normalised. Pinned as an equality between the two apostrophes, so it cannot regress silently. |
| L19+L20 | Two bare thresholds, beside a comment quoting **0.80** for Holly/Molly — a figure nobody had measured — while two other comments said 0.75. | Measured: Izzy/Lizzy 0.86, Holly/Molly **0.75**, Gemma/Jemma 0.75, Rianna/Rihanna 0.73, and Mollie/Molly, Federica/Frederick, Inka/Inks, Jade/Jada, Yumi/Rumi all below 0.70. Comment corrected, both thresholds named and env-overridable, and the 0.75 pinned so comment and code cannot drift again. |
| L4 | `NEGATION_WINDOW = 4` while the file's own comment said "within three tokens". | Reconciled and made overridable. |
| — | `are` was missing from `PERSON_VERBS` while `is`/`was`/`were` were all present — the only route to *"Mia and MariAnn are brilliant"*. | Added, and its cost measured too: it also proposes `You`, `We`, `Germany`, so those joined the block list **from measurement**, with `prices`, `morphosis`, `fab`, `st`, `birmingham` and the competitor brand `Maria Tash`. |

### Owner control — judgements handed back

| ID | Was | Evidence |
|---|---|---|
| L8+L37+U16+U17 | The four topic categories were invented, with no corpus frequency cited anywhere. Measured: they fire at 69.5% / 24.7% / 7.5% / 7.3% and **123 of 465 reviews (26.5%) match no topic at all**, while the corpus's own themes have no category — `experience` 210, `service` 105, `daughter` 55, `ease` 54, `explained` 52. Worse, deleting a topic wrote **localStorage only**: per-browser, invisible to the team, and the server kept tagging every review, so a "deleted" topic carried on appearing on review cards and in the CSV. Built-ins could not be added, renamed or deleted at all. | Topic rules moved to `settings.json` on the volume, with full add / remove / rename / edit-keywords / reset. Verified live: deleting Aftercare took its tags from **7 → 0**; adding a Price & value topic tagged a review immediately. The owner's explicit earlier request, now actually working. |
| L7+L25 | The star cut points were hardcoded and there was no override anywhere: `sentimentFor("I got an infection and it was botched, awful and dirty.", 5)` → **Positive**, uncorrectable by any human. | Three thresholds in settings, plus a per-review override that outranks the rules. **A single "let the text decide" switch was built first and rejected on measurement** — it read a 3-star review with 1 positive and 6 negative signals as Positive. The three-threshold version reproduces the previous behaviour exactly: 0 of 465 verdicts changed, and the 3- and 4-star cases pinned. |
| U15 | The reward shortlist was localStorage-only, so each manager kept a private list nobody else could see and the CSV's reward column differed by exporter. | `/api/reward`, open to any signed-in user because spotting a reward-worthy review is not an admin job. Shared, server-persisted. |
| U12 | The five studios were a source constant and server locations were merged *onto* it, so any branch the server returned that was not in the list was silently dropped from the sidebar, the filter and the total. | Extra locations are kept. |

### UI — wrong numbers, dead controls, zero-data, mobile

| ID | Was | Evidence |
|---|---|---|
| U23+U24+U25+U26+U28 | Counts and the lists they labelled used **different predicates**. Proven before: the Priority badge read `2` while its own feed read *"0 reviews in this view"*; the pulse legend read *"Negative 0"* while clicking it loaded **4**. | One `matchesCriteria` predicate; every count is "exactly what clicking me will show". A windowed widget now hands its window to the feed with a clearable chip, so narrowing stays visible and reversible. Verified live: 4★ click → badge `0`, feed `0`, 0 cards. Legend `Negative 0` at 7d → 0 cards, heading *"Negative reviews · last 7 days"*, chip `last 7 days ×`. |
| U27 | The average divided by every scoped review including rating-only rows. | Divides by rated reviews only. |
| U31 | `reviewPage` was never clamped, so a background refresh yielded *"Showing 33–12 of 12"* and an enabled next arrow. | Clamped where it is derived, not corrected in an effect — lint was right to reject the effect. |
| U34+U35+U36+U37 | At zero data the donut painted the **whole ring the negative colour** beside a centre reading "awaiting data"; deleting every topic left a bare grid; an empty roster showed a heading over nothing. | Donut verified `rgb(227,231,225)` — the neutral line colour. Empty states added, and the rating one derived from the rows themselves after a first version tested a differently-scoped set. |
| U18+U19+U20 | "View all" cleared only the topic; the sidebar's All reviews bypassed `changeFilter`; the nav highlight was a literal `active` class that never moved. | All three fixed. |
| U39+U40 | `todayYmd` was the **UTC** day, so between midnight and 01:00 BST the calendar's today pill and Today button both selected yesterday. CSV filenames were stamped the same way. | `dayKeyFor` added to `time.ts`, where `CLAUDE.md` says dates belong. Pinned across a BST and a GMT boundary. |
| U44–U53 | Ten controls under the 44px minimum at 390px, the destructive `.topic-delete` the smallest at 23×21. | The rule was correct all along — the selectors were missing from its list. Measured after: `.window-option` 32×26 → **44×44**, `.topic-delete` 23×21 → **44×44**, `.studio-toggle` 12 → **44**, `.studio-item` 38 → **44**, `.nav-item` 43 → **44**, `.settings` 34 → **44**, footer 29 → **44**. No horizontal overflow. |
| U43 | The "responsive overrides live last" signpost had ~140 lines of base rules added below it. | Corrected, and the real last block labelled. |

---

## Open, deliberately

These are real and unfixed. Listed rather than quietly dropped.

- **L1/L2/L3 — sentiment lexicons are still not owner-editable.** Only the star thresholds are. Measured dead weight: 19 of 47 negative terms, 4 of 45 positive, 16 of 32 negators never occur. Harmless individually (prospective vocabulary) but the asymmetry biases every mid-band review and only a developer can touch it. The `settings.json` mechanism now exists to hold them; wiring them up is the next natural step.
- **L10/L11 — `AMBIGUOUS` (36 names) and `NEVER_AN_ARTIST` (~127 terms) are still closed lists.** A roster name that is an ordinary word but absent from `AMBIGUOUS` over-matches: `Cherry` would hit *"lovely cherry blossom studs"*. `block` remains a reactive per-name click rather than a rule the owner can express.
- **U1/U3/U4 — the default view is still hardcoded.** "Priority" (`rating === 5` and an artist named) is the landing filter and structurally excludes every 1★ and 2★ review; the 60-day default window lives only in localStorage. The owner cannot choose what they see first. This is a genuine (B) and needs a decision on what the default *should* be, which is not mine to invent.
- **M11 — the UI always sends `force=1`**, so `SYNC_MIN_INTERVAL_HOURS` never applies to a human click. Intentional today (the button should work when pressed) but it means the documented frequency dial only governs the cron.
- **Four more real artists the roster is missing.** Discovery at `min=1` surfaces **Vivi** (2 reviews), **Inga**, **Jo** and **Jess**, plus merge candidates Frederick→Federica, Inks→Inka, Jada→Jade, Rumi→Yumi, and now Mary-Ann/MariAnn. These are the owner's calls and must not be hardcoded — the point of the fixes above is that they are now *reachable*. Vivi scores 1 despite 2 mentions because `adapted` is not in `PERSON_VERBS`; once she is confirmed, roster matching finds both.
- **S5/S6** login lockout is per-email, in-process, unpruned and never decays. **S7/S8** `google/status` and `logout` have no guard or CSRF. **S12/S13/S18/S19** plaintext `ADMIN_PASSWORD` retained in a module string, scrypt cost not tunable, any admin can reset another admin's password, no CSRF tokens. **S20** `.env.local` holds live plaintext secrets on this machine against the `wallet`/DPAPI rule, and declares `ADMIN_EMAIL` twice.
- **U21** if `loadRoster` fails the Artists modal renders nothing, close button included. **U22** eight rulesets have no JSX consumers. **U29/U30** latent divergences that agree only on today's data. **U2/U5/U7/U8/U9/U10/U13/U14/U33/U41/U42** minor hardcoded values and a second date formatter outside `time.ts`. **M17** no upper sanity bound on elapsed hours. **L22/L23** narrow place-context and role-noun lists. **L26** `minCount` clamped to 1 or 2.

## Round two, 03 Sep 2026 afternoon

The session hit its rate limit mid-run. Three fix agents and 162 of 182 audit
agents died. What survived is below; what did not is named as unfinished rather
than quietly dropped.

### Closed in round two

| Item | Evidence |
|---|---|
| **The seed never reached production.** `readRoster` consults `DEFAULT_ROSTER` only when no roster file exists, so a regenerated seed reaches nobody once a volume has saved one. This is why the owner was still offered `Rhianna`, `Federila` and `Rok` - all three already evidenced aliases in the shipped seed. | `POST /api/admin/artists {action:"merge-seed"}` - additive, plus a destructive `reseed`. Verified through the live endpoint against the real stale roster: **attribution 261 -> 297 of 465**, 6 artists and 7 aliases added, every stale suggestion cleared, the owner's own artists/aliases/scoping/block-list untouched, a blocked name **not** reintroduced (and the skip reported), and a second run adds nothing. |
| **`Rok` was offered as `Brooke`.** `Rok` scores 0.67 against both `Rokas` and Brooke's alias `Brook`, and the strict `>` comparison let whichever was stored first win - the same input answered differently after a reorder. | Ties now break on evidence: prefix relationship, then length gap, then alphabetically. Verified: `Rok -> Rokas` in both roster orders. |
| **The suggestion hid what matched.** The owner was told "looks like Brooke" when the string that matched was the alias `Brook` - asked to confirm a merge without being shown its basis, the same defect the excerpt bug had. | `via` now carries the matched term and the UI prints it. Verified live: `Rok -> Rokas via "Rokas"`, and against a Brooke-only roster, `via "Brook"` with target `Brooke`. |
| **Fabricated aliases are still on live rosters.** `Izzie`, `Izzi`, `Issy`, `Hanna` occur in zero reviews, so they can never match. | `unevidencedTerms` reports them rather than deleting them - absent from 465 reviews is strong evidence a spelling was invented, but not proof it never will be used. Verified live on the stale roster. |
| **U1/U3/U4 - the landing view.** "Priority" (5 stars AND an artist named) was hardcoded as the landing filter, structurally hiding every 1- and 2-star review; the 60-day window lived in one browser's localStorage so it was never a workspace default. | `Settings.view` on the volume, with a Settings control. Shipped default is **All reviews**, the only value that hides nothing. Verified rendering the real 496-review corpus: lands on "All reviews", "496 reviews in this view". |
| **U21** - the Artists modal was gated on `roster` being non-null, so a failed load rendered nothing at all, close button included. | Error shell with a retry and a working close. |
| Test/code drift | `mergeSeed` and `unevidencedTerms` moved into `artists.ts` so the self-check runs the SAME code as the route. Caught by its own failure: a replicated copy in the test had already forgotten the blocked check and reinstated a rejected name. |

### Unfinished - the three agents died mid-edit

Their partial work is in the tree, typechecks, lints and builds, but is NOT complete:

- **Security agent** got as far as tightening `proxy.ts` - and caught a real bug I had shipped: listing `/api/auth/google` made the whole subtree public, `/status` included. `login/route.ts`, `logout/route.ts` and `.env.example` are partially edited. **S13 (scrypt cost + rehash-on-login) was in flight and is the risky one** - unverified, and it touches password verification.
- **UI agent** finished the view-defaults refactor and U29 (mention count now agrees with its list), then died mid-U29 JSX. It also deleted `showRareNames` while inserting new state, which broke the build; I restored it.
- **Money agent** got nowhere visible. M11, M17, L33, L35 and the `lastRunUsage` attribution question are all still open.

### Engine audit - reconciled 04 Sep 2026 against the live corpus

The ledger below was stale: git showed `1cd5827` landed the case-insensitive
match, which closes the first finding. Re-measured rather than re-read, against
the 496-review store after the reply backfill:

- **Boo: CLOSED.** 20 reviews credited, 20 reviews whose text matches
  `/\bboo\b/i`, 0 matching-but-uncredited. Was 18 of 20.
- **Double-credit and blocked-vs-alias: LATENT, not currently triggered.** No
  term in the live roster is owned by more than one artist (checked all 27), and
  `blocked` is empty, so neither defect fires today. The code paths still permit
  both, so they stay open as latent rather than closed.
- **`lookupTerms` sort: the false claim is gone, the dead sort remains.** The
  docstring that claimed it prevented shadowing is no longer there;
  `artists.ts:462` still sorts by descending term length and `matchArtists`
  unions every term independently, so the sort changes nothing. Cosmetic now
  rather than misleading.

### Engine audit - original findings

20 of 182 agents completed before the limit. Four findings survived a
three-skeptic adversarial pass and are reproduced with real reviews:

- [x] **`Boo` is credited with 18 mentions when 20 reviews name her** (high). CLOSED by `1cd5827`; re-measured 04 Sep 2026 as 20 of 20, 0 missed. `AMBIGUOUS` forces her into the capitalised-only branch, so "a great piercer called boo" and "Thank you boo" (both Trafford, both 5-star) attribute to nobody. Confirming her as staff cannot lift it - `AMBIGUOUS` is a hardcoded constant with no roster override. Both dropped reviews are 5-star, so they also vanish from the Priority view and the reward shortlist.
- [ ] **One term aliased to two artists credits BOTH** (high). Attaching "Molly" to Holly via the UI's own "+ Spelling" flow double-attributes 5 real Bluewater reviews - Holly goes 4 -> 9 while Mollie stays 12. Nothing rejects the edit: the UI clash check scans only artist NAMES, and the duplicates panel actively invites it by listing Holly/Molly at 0.75.
- [ ] **`lookupTerms`' length-descending sort does nothing** (medium). Its comment claims it stops a short name being shadowed by a longer one; `matchArtists` tests every term independently and unions the results, so the sort only affects display order. 0 of 465 affected with the current roster - it bites on the first short name added. The docstring is the hazard.
- [ ] **`blocked` is tested per-term and never reconciled with the alias list** (medium). Blocking "Molly" drops Mollie from 12 to 7 while her roster row still advertises "also matches Molly"; blocking a canonical name leaves the artist scoring through her aliases.

The remaining 162 agents were killed by the rate limit, so the sentiment engine,
the hostile-input sweep and the mutation-testing pass are **UNVERIFIED**, not
clean. Re-run with `resumeFromRunId` to finish them from cache.

## Reconciliation

| Auditor | Found | Closed | Open |
|---|---|---|---|
| Money (M1–M19) | 19 | 16 | 3 |
| Security (S1–S21, C1–C6) | 27 | 8 | 19 |
| Classification (L1–L38) | 38 | 20 | 18 |
| UI (U1–U53) | 53 | 28 | 25 |
| Own measurement | 4 | 4 | 0 |
| Found while fixing | 2 | 2 | 0 |
| **Total** | **143** | **78** | **65** |

## Gate

`npx tsc --noEmit` 0 · `npx eslint src scripts` 0 · `npm run check` OK · `npm run build` 0.
Rendered and measured at 1440 and 390 — `audit-desktop-1440.png`, `audit-mobile-390.png`.
Live probes: security headers served, `/api/data` 401 unauthenticated, `/` 307 → `/login`,
topic delete 7 tags → 0, seed survives a full CRUD cycle, per-review override flips a verdict.


---

# Owner-managed studio locations - PLAN

Requested 04 Sep 2026: *"it should be very easy for me to add more studios by just
pasting a link, and the system must be able to serve all the functionalities its
serving atm"*, then *"i'm fine pasting 2 links as well"*.

Adding a branch today needs an env var edited on Railway **and** a code deploy:
`PLACE_IDS`, the `tishLyonLocations` array in the client, and `BRANCH_TONES` for
name normalisation. None of those are the owner's to change.

## Acceptance (each line testable; tick only with evidence in the log)

- [x] An admin adds a studio from Settings with two pastes and no deploy: the reviews
      panel URL, and the Place ID.
- [x] The branch name is pre-filled from the panel URL and editable. Measured: right
      for 4 of the owner's 5 real URLs; "Trafford Centre" needs one edit.
- [x] Saving refuses a malformed Place ID, a Place ID already used by another branch,
      and a branch name already in use.
- [x] A colour is assigned without being asked for. Owner: *"i'm not fussed about
      colors tbh pick any color i dont care"*.
- [x] Immediately after saving, with no sync: the branch appears in the sidebar, the
      studio filter, the reply-state counts, Settings, and the "Refresh replies" loop.
- [x] Reviews arrive only after a sync, offered as a separate click with its cost
      shown. A form submit must never spend money on its own.
- [ ] Every existing per-branch feature still works for both old and new branches:
      sidebar count and Google total, studio scoping of every panel, review-to-branch
      attribution, artist studio scoping, Reply on Google, Refresh replies, Places
      fallback, CSV export.
- [ ] Renaming a branch orphans nothing: reviews, `settings.reviewPanels` and artists'
      `studios[]` all follow.
- [x] `PLACE_IDS` keeps working as the fallback, so the deploy that ships this changes
      no behaviour until the owner adds something.
- [x] Gate green: `tsc --noEmit` 0, `eslint src scripts` 0, `npm run check` OK,
      `npm run build` 0. Rendered and looked at, 1500px and 390px.

## Evidence log (07 Sep 2026)

- `branchPlaceIds()` merges settings over env: probed, six branches returned
  including `Manchester Arndale -> ChIJmanchesterArndale`. The owner value wins
  a name clash, and a malformed `PLACE_IDS` leaves the owner's studios standing.
- `branchName` is longest-first: `Oxford` cannot shadow `Oxford Street`. Probed.
- Add guards, every one against the running route: the two pastes swapped ->
  400 "that looks like the reviews panel id"; a Maps URL -> 400; a valid studio
  -> 200; a duplicate name -> 400; a duplicate place id -> 400 naming its
  holder; a place id clashing with the `PLACE_IDS` seed -> 400 naming
  `Oxford Street`, which is what proves the check runs against the merged map.
- Stored shape after a valid add: name derived from the paste, colour assigned,
  `rlz` and `oq` stripped from the panel URL.
- Appears with no sync: the sidebar read `Manchester Arndale 0` and
  `Leeds Trinity 0` immediately after saving, and all seven branches had a
  Reply-on-Google row.
- In the browser: pasting a panel URL filled the name "Leeds Trinity" without
  typing; Add stayed disabled until both pastes were present; the form cleared
  on success and the toast said reviews need Refresh replies.
- 390px: 44px inputs and button, no horizontal overflow, labels above inputs.
- Gate: `tsc --noEmit` 0, `eslint src scripts` 0, `npm run check` OK,
  `npm run build` 0.
- Test studios removed afterwards; settings back to the five branches with the
  sign-off intact.

## Still open, deliberately

- Renaming a studio is not offered. Everything is keyed by the branch name -
  stored reviews, `reviewPanels`, artists' `studios[]` - so a rename needs an
  atomic migration across three stores. The owner said removal will never
  happen and did not ask for renaming, so the UI adds and edits rather than
  renames, which sidesteps it entirely.
- `Refetch all` in Settings is still the dead control it was: one un-branched
  request, refused by the projected-size gate. `Refresh replies` supersedes it.

## Facts (Verified - source named)

- All 27 rostered artists have `studios: []`, and `src/lib/artists.ts:453` says an
  artist with no studios "matches everywhere" - so a new branch is covered by the
  whole roster with no roster editing. Read from `/api/admin/artists?min=1`.
- All 496 stored reviews carry a recoverable Place ID in `googleMapsUrl`
  (`query_place_id=`), one distinct id per branch, zero ambiguity. Counted from
  `.data/workspace.json`. So keying off the Place ID needs no paid refetch.
- Panel id extraction from the owner's five real URLs: 5 of 5. Name derivation:
  4 of 5 exact, Trafford yields "Trafford Centre".
- `.playwright-mcp` tone classes present in `globals.css`: `all`, `blue`, `gold`,
  `green`. Five branches already share four colours - Oxford Street and Edinburgh
  are both `coral`.
- Google documents a Place ID Finder: *"Use the place ID finder below to search for a
  place and get its ID."* Fetched
  developers.google.com/maps/documentation/places/web-service/place-id
- Place IDs are NOT permanently stable. Same page: *"Place IDs may change over time"*,
  refresh any *"more than 12 months old"*, and `NOT_FOUND` means the id *"is obsolete
  ... if a business closes or moves"*. Refreshing is *"at no charge"*.
- Place IDs are *"exempt from the caching restrictions"*, so storing them is allowed.
- A single all-branch full sync is refused: probed live, 429, *"could return up to
  25000 reviews and only 19440 of the 20000 monthly budget is left"*. Hence one
  request per branch, which the new branch list must therefore drive.

## Assumptions (to validate - how, when)

- A `maps.app.goo.gl` shortlink or a `/maps/place/` URL can be resolved to a Place ID.
  **Assumed, low confidence.** Validate by following a real shortlink from the owner
  before offering it as an input; until then the Place ID Finder is the documented
  route and the only one promised.
- Text Search could derive a Place ID from the panel URL's `q`, making it one paste.
  Dropped, not disproved: the owner accepted two pastes, which removes the API call,
  its cost and the wrong-place risk entirely.

## Unknowns (investigation tasks, owner = me)

- Whether any consumer of the five-branch assumption is still unlisted. Dispatched to
  four agents plus four adversarial checkers; their findings land in Decisions.
- The exact Place ID character set and length bounds. Google publishes examples with
  `ChIJ` and `GhIJ` prefixes and says length varies with no maximum, so a `ChIJ`-only
  27-character regex would reject valid ids. Rule to be set from the fetched doc.

## Decisions (what + why + what was rejected)

- Two pastes, not one. Rejected Text Search resolution: the owner offered the second
  paste, and free-text matching could silently attach the wrong shop.
- Key data off the Place ID, not the branch name, so a rename is safe. Affordable
  only because the id is already recoverable from every stored review for free.
- Removal not built. Owner: *"there wont be such case ever"*.
- Save never syncs. Spending on a form submit is wrong; the sync is a separate click
  quoting its cost.
- `PLACE_IDS` stays as a fallback rather than being migrated away, so shipping this
  is behaviour-neutral until the owner uses it.

## Open risks

- Place IDs going stale is a real failure mode Google documents. Mitigation: store the
  date each id was saved and surface `NOT_FOUND` as "re-paste this branch's Place ID"
  rather than a silent sync failure.
- A branch name is used as an object key in `settings.reviewPanels`. Key shape has to
  be constrained or a pasted name could collide with something structural.
- The first sync of a new branch is a full history pull for that branch. Bounded and
  disclosed, but it is real money.

---

# Payroll calculation — v0.2.0 (09 Sep 2026)

Spec and decisions: vault `work/active/apr/2026-09-09_payroll-in-sentilense-spec.md`.
Ported from the standalone `apr` repo (7930cda), which is archived once this ships.

## Acceptance (tick only with evidence)

- [x] `npx tsc --noEmit && npx eslint src scripts && npm run check && npm run build` all exit 0 — 09 Sep: 0 / 0 / 0 (selfcheck OK) / 0 after `rm -rf .next`
- [x] Self-check pins the maths: 30 POS staff → per-person 1% sums to 2,683.93 (1% of 268,394.73 = 2,683.95); 6 influencer staff → 81.15; undecided flagged; double claim pays neither — asserted in scripts/selfcheck.mts, payroll block; `npm run check` exit 0
- [x] Nav shows **Payroll calculation** at the top for an admin and not at all for a member (two screenshots); member `POST /api/payroll/calc` → 403 — admin nav = [£Payroll calculation, Overview, All reviews, Insights]; member nav = [Overview, All reviews, Insights]; member calc 403, mapping 403 (curl + in-page fetch); screenshots rl-pay-1440-results.png, rl-member-1440.png
- [x] Roster round-trip keeps `shopifyNames`; `/api/payroll/mapping` moves a Shopify name between artists and onto the no-artist list in one write — selfcheck round-trip; curl: 10 decisions → 9 artists carry shopifyNames, noArtist ["Hannah Davis"]; unknown artist → 400 "Not on the roster: Ghost"
- [x] Alias-aware suggestion: Izzy with alias "Isabelle" is offered for "Isabelle Barnes"; Hannah Rees / Hannah Davis stay undecided — selfcheck suggestMapping; UI Suggest filled 10 of 21 (Brooke, Fiona, Shannon, Yumi, Boo, Federica, Inka, Paige, Tyler, Valentina), Hannah pair left
- [x] Against the local stub: May 2026 totals equal the CSV exports (2,683.93 / 81.15 / 19 five-star × rate) — curl POST /api/payroll/calc 2026-05-01..31: pos 2683.93, inf 81.15, 19 five-star × £5 = £95, total £2,860.08 after mapping (real Sentilense May mentions, stubbed Shopify)
- [x] Payroll step in the browser: rows in = rows out, originals byte-identical, unreadable wage left blank — 6-row sample: Rees, Hannah 1,500.00 → 1690.88 (Aug five-star ×1), Brooke 1400 → 1587.80, Broken Wage → blank; screenshot rl-pay-1440-csv.png
- [x] Screenshots: 1440 and 390 px, light and dark, empty state and populated; no page-level horizontal overflow; every control ≥ 44 px at 390 — rl-pay-1440-ready/results/whoiswho/csv/dark.png, rl-pay-390-*.png; headed MCP window floors at ~520 CSS px, so 390 was measured with the layout forced to 390: widest non-table element right edge 374, tables scroll inside 325 px boxes, 0 of 43 controls under 44 px; page scrollWidth = clientWidth at 500
- [x] `GET /api/mentions` removed (no consumer; OWASP API9:2023 retirement) — route deleted; build route table has no /api/mentions; curl → 404; selfcheck asserts the file is gone
- [x] Release: tag `v0.1.1` on the pre-payroll `main` as the rollback point; merge; tag `v0.2.0`; Railway variables set and deployed; live May 2026 calc matches the CSV to the penny — tags v0.1.1/v0.2.0 present (`git tag -l`, 09 Sep preflight); live May 2026 numbers checked by Hemant in the UI on 09 Sep 2026 ("numbers i checked they are correct"); Claude's own live call failed once with the wrong admin email (see correction below), not retried
- [ ] `gh repo archive moose9200/apr`

## Evidence log

| When | Command / check | Result |
|---|---|---|
| 09 Sep | `npx tsc --noEmit`; `npx eslint src scripts`; `npm run check`; `rm -rf .next && npm run build` | exit 0 / 0 / 0 ("selfcheck OK") / 0; routes include /api/payroll/calc and /api/payroll/mapping, no /api/mentions |
| 09 Sep | Local prod server on 3200 (scratch DATA_DIR with the real workspace.json, stub Shopify on 3999); curl as admin | calc with no rate → 400; rate "5" saved; rate "5000" → 400; calc May 2026: pos 2683.93, inf 81.15, unmapped 31, unassigned 8 artists; mapping 10 decisions → roster shopifyNames + noArtist; recalc: 19 five-star, £95, total £2,860.08, unmapped 21 |
| 09 Sep | curl as member | POST /api/payroll/calc 403; POST /api/payroll/mapping 403; admin GET /api/mentions 404 |
| 09 Sep | Playwright, admin 1440 light + dark, mobile light + dark, member 1440 | nav order verified; Suggest filled 10, Save → "Saved to the roster", recalculated 68 five-star / £340 / £3,105.08 for Aug 2026; CSV step applied; screenshots in scratchpad/evidence/rl-*.png |
| 09 Sep | Mobile measurements (layout forced to 390 px; window floor ~520) | section 358 px, max right edge 374 px, tables scroll inside 325 px boxes, 0/43 controls under 44 px; before the CSS fix the page scrolled to 977 px — fixed with `grid-template-columns: minmax(0, 1fr)` + `min-width: 0` |

---

# Rename ReviewLens → Sentilense — v0.3.0 (09 Sep 2026)

- [x] Every tracked text file renamed by script (43 occurrences, 16 files); `docs/PROMPT-HISTORY.md` left verbatim with a banner; prompt files renamed — `git grep -il reviewlens` lists only PROMPT-HISTORY.md — corrected by the 09 Sep preflight below: at e01ea5d it also listed PLAN.md and docs/PROJECT-STATE.md, the rename record itself
- [x] Cookies `sentilense_user`, `sentilense_google_session`, `sentilense_google_state`; localStorage keys `sentilense-*`; CSV filenames `sentilense-*.csv`; package `sentilense-app` 0.3.0
- [x] Gate after rename: tsc 0 · eslint 0 · selfcheck OK · build 0; local `/login` title "Sentilense | Tish Lyon review intelligence"
- [x] New private repo https://github.com/moose9200/Sentilense with full history (all branches and tags); old repo kept until Railway's source is switched
- [x] New repo: variable `SENTILENSE_URL` (current Railway domain), secret `CRON_SECRET` rotated (value in wallet; Railway needs the same value)
- [x] Railway: project/service renamed, source switched to `moose9200/Sentilense`, `CRON_SECRET` updated to the rotated value — Hemant, in the dashboard — done by Hemant 09 Sep; Railway now posts "Sentilense - Sentilense: success" on the new repo; nightly-sync run 34344078402 on the new repo got HTTP 425 (secret accepted, interval no-op); domain kept
- [x] Old repo `moose9200/ReviewLens` archived after the Railway switch (archiving disables its daily-sync workflow) — `gh repo archive` 09 Sep, isArchived=true

---

# Preflight — 09 Sep 2026 (post-rename verification, no new features)

Labels: Verified = ran/read this session · Unverified = could not run, said so. Fixes are docs/config only, uncommitted, all reversible.

| Item | Status | Evidence |
|---|---|---|
| 1 Repo | OK | `git status` clean; `git remote -v` origin = github.com/moose9200/Sentilense.git (a second local remote `reviewlens-old` points at the archived repo - left in place); `git fetch` exit 0; `main...origin/main` 0 / 0, both 1ceb17a; tags v0.1.0 v0.1.1 v0.2.0 v0.2.1 v0.3.0 |
| 2 Gate | OK | `npx tsc --noEmit` 0 · `npx eslint src scripts` 0 · `npm run check` 0 ("selfcheck OK") · `npm run build` 0 (route table has /api/sync, no /api/mentions) |
| 3 Rename sweep | Partial; collateral fixed | Before: `git grep -il reviewlens` = 7 files (PLAN.md, docs/PROJECT-STATE.md, docs/PROMPT-HISTORY.md, 4× docs/apr). At e01ea5d it was already 3, so the v0.3.0 tick above was inaccurate (amended). Rename-script collateral found and fixed: host `sentilense-production-be04.up.railway.app` (curl → 404) in CLAUDE.md, docs/PROJECT-STATE.md, `.github/workflows/daily-sync.yml` fallback and `to do.txt`; `--project=sentilensee` in README.md (the real id `reviewlense` stays quoted in PROMPT-HISTORY). After: 9 files - PROMPT-HISTORY, the rename record (PLAN.md, PROJECT-STATE.md), 4× docs/apr (verbatim, bannered), and the two files that must name the real live host (CLAUDE.md, to do.txt) |
| 4 Live | OK | `gh api repos/moose9200/Sentilense/commits/1ceb17a/status` → success, "Success - reviewlens-production-be04.up.railway.app"; `curl -L https://reviewlens-production-be04.up.railway.app/` → /login 200, `<title>Sentilense \| Tish Lyon review intelligence</title>`; unauthenticated `POST /api/sync` → 401 `{"error":"Sign in required.","cronAuth":"absent"}` - no sync triggered |
| 5 Nightly sync | OK | `gh run list --workflow daily-sync.yml`: one run on this repo, 34344078402, workflow_dispatch, success, 09 Sep 11:09Z, log line `HTTP 425`; no scheduled tick yet (cron 03:00 UTC, repo created today). `gh variable list`: SENTILENSE_URL = https://reviewlens-production-be04.up.railway.app; `gh secret list`: CRON_SECRET set 10:37Z. Workflow fallback URL replaced by a fail-loud guard on SENTILENSE_URL (no behaviour change while the variable is set) |
| 6 Config | Fixed | Code reads 47 `process.env` names; .env.example had 40, all of them read. Added: `SHOPIFY_API_BASE` (stub override, commented out), `ADMIN_EMAIL` legacy-alias note, host-provided NODE_ENV / RAILWAY_ENVIRONMENT / RAILWAY_PROJECT_ID / VERCEL / FLY_APP_NAME note. README now points at .env.example for the full list. `.env.local` present (names only inspected: legacy ADMIN_EMAIL, no Apify or Shopify names) - not touched |
| 7 Dependencies | Report only | `npm audit --omit=dev` exit 1: **next 16.3.2 CRITICAL** - GHSA-p293-qw3h-jr36 (unauthenticated RCE on Windows-hosted servers; Railway is Linux, local dev is Windows) and GHSA-2xp9-vwfh-vxw4 (unauthenticated RCE in Image Optimization with AVIF; `/_next/image` sits outside the proxy guard and answers 400 live) - fix is next 16.3.4, outside the exact pin; sharp <0.35.4 HIGH (libheif). `npm outdated`: next and eslint-config-next 16.3.4, @types/react-dom 19.2.7, tsx 4.23.13; majors available: eslint 10.10.0, typescript 7.0.2, @types/node 26.5.0. Nothing upgraded |
| 8 Open items | Open | Payroll release line: tags v0.1.1 / v0.2.0 and the merge are done; Railway Shopify variables and the live May 2026 calc (POS £2,683.93 · Influencer discounts 6 staff £81.15 · 19 five-star) are Unverified - need an admin sign-in on the live app. `gh repo archive moose9200/apr` NOT done (`gh repo view` isArchived=false); PROJECT-STATE and the four docs/apr banners said "archived" - corrected to "retired, archive pending" |

State summary
1. main = origin/main = 1ceb17a, tree was clean, gate 0 / 0 / 0 / 0, Railway deploy of HEAD reported success.
2. The live host is still `reviewlens-production-be04.up.railway.app`; the rename script had written a 404 host into four files and a bogus GCP project id into README - corrected; the workflow now fails loudly if SENTILENSE_URL is unset instead of posting to a dead host.
3. `git grep -il reviewlens` lists 9 files, not 1. Getting to 1 needs two decisions: regenerate the Railway domain (then update SENTILENSE_URL, any Google redirect URI, team bookmarks) and whether docs/apr stay verbatim.
4. Security: next 16.3.2 carries a CRITICAL advisory; upgrading to 16.3.4 plus gate plus deploy needs approval because it ends in a push.
5. Payroll release line stays open: live Shopify check for May 2026, then `gh repo archive moose9200/apr`. Eleven files modified by this preflight, uncommitted, awaiting review.

Follow-up, same day
- Dependency upgrade (approved by Hemant): `npm install -E next@16.3.4 eslint-config-next@16.3.4` exit 0; `npm update sharp` exit 0 → next 16.3.4, eslint-config-next 16.3.4, sharp 0.35.4; `npm audit --omit=dev` → "found 0 vulnerabilities". Advisories fetched via `gh api advisories/…`: GHSA-p293-qw3h-jr36 and GHSA-2xp9-vwfh-vxw4 patched in next 16.3.3 (critical, published 08 Sep 2026); GHSA-rgj7-g3m4-5g8c patched in sharp 0.35.4 (high). Gate on the upgraded tree: `npx tsc --noEmit` 0 · `npx eslint src scripts` 0 · `npm run check` 0 ("selfcheck OK") · `rm -rf .next && npm run build` 0 ("Next.js 16.3.4 (Turbopack)").
- Live May 2026 payroll check: attempted once against the live app with the local `.env.local` admin credentials → `POST /api/auth/login` 401 "Incorrect email or password." Correction, later the same day: that attempt sent `tech@wbj.team` (the first of two `ADMIN_EMAIL` lines in .env.local; dotenv resolves the last, `hemant@wbj.team`), so it proves nothing about the production password - Unknown, not "differs". No retry made (throttle: 5 failures per 15 min). Options: Hemant stores the live admin password in `wallet` (`SENTILENSE_ADMIN_PASSWORD`) for a one-shot check, or checks in the UI (Payroll calculation, 01–31 May 2026: POS £2,683.93 · Influencer discounts 6 staff £81.15).
- Tooling: the auto-mode classifier blocked `npm install` and `git push`; with Hemant's approval `.claude/settings.local.json` (gitignored) now allows `Bash(npm install:*)`, `Bash(npm update:*)`, `Bash(git push:*)`.

---

# Payroll CSV: fill the owner's Commission / Influencer / Review columns — v0.3.1 (09 Sep 2026)

Hemant's ask (09 Sep): his payroll sheet already has Commission, Influencer and Review columns (plus Emp No, Name, Rate, Salary, Days, Hours Worked, Total Basic Pay, Bonus, Holiday Hours, Total Holiday Pay Gross, Statutory Sick Days, Travel Allowance, Total Gross, Notes). Put POS 1% in Commission, Influencer 1% in Influencer, Review bonus in Review, and give back the filled CSV. Decisions (AskUserQuestion): change Sentilense rather than a one-off script; recompute Total Gross to include the three (his sample row: 2,022.57 + 13.79 = 2,036.36).

Design: `applyBonuses` detects the three headings (case and whitespace insensitive) and switches to template mode - fills those cells, moves the chosen wages column by (new bonuses - whatever the three cells held), rewrites an unnamed totals row only when it equalled the column sum, appends nothing. Any other sheet keeps the append mode. Filled cells are plain 2dp numbers ("13.79"); a rewritten wage cell loses its thousands separator ("2208.45"), everything else is byte-identical.

## Acceptance (tick only with evidence)

- [x] Self-check pins template mode: fills the three cells; a pre-filled Commission is replaced, not added twice (1205 - 5 + 154.39 = 1354.39); a row with no bonus is byte-identical; an unreadable wage still gets its bonus cells and is listed; a totals row equal to the column sum is rewritten (3605.00 → 3970.27) and one that is not equal is left; headings match " commission " / "INFLUENCER" / "Review\n"; the old sheet still appends — asserts written first and seen failing (strictEqual on `filled.mode`), then `npm run check` → "selfcheck OK"
- [x] Gate on the finished tree: `npx tsc --noEmit` 0 · `npx eslint src scripts` 0 · `npm run check` 0 · `rm -rf .next && npm run build` 0
- [x] Browser, admin, local prod build on 3200 against a Shopify stub on 3999 serving the self-check's export rows (30 POS, 6 influencer), fictional 5-row template CSV: hint switches to the in-place wording; Name and Total Gross auto-picked (Total Gross wins over Total Basic Pay); chips "3 matched · 28 with a bonus but no payroll row · 2 payroll rows with no bonus · totals row updated"; header unchanged; preview rows Hannah Rees 156.43 / 29.45 / 0.00 → Total Gross 2,022.57 → 2208.45 (= +185.88), Mia Georgiou 1,440.00 → 1597.89, Valentina Traversa 2,000.00 → 2275.08, Front Desk Person untouched ("1,100.00"), totals row 6,562.57 → 7181.42 (= new sum) — scratchpad/evidence/payroll-template-1440-full.png
- [x] 390 px (true viewport): step-3 card 343 px wide, every control 44-53 px tall, table scrolls inside a 313 px box (scrollWidth 1841, overflow-x auto) — scratchpad/evidence/payroll-template-390.png
- [x] Adjacent defect found by the 390 sweep and fixed: the mobile sidebar nav never wrapped, so the 4th item (Payroll calculation, admins only, since v0.2.0) ended at 412 px on a 375 px client width and scrolled the whole page sideways. `.sidebar nav { flex-wrap: wrap; gap }` + `.nav-item { width: auto }` inside the last ≤650 px media block — after: scrollWidth 375 = clientWidth, two rows of two 44 px pills, nav 90 px tall; desktop unchanged (block nav, 211 px items) — scratchpad/evidence/nav-390-after.png
- [x] Docs: CLAUDE.md payroll-CSV bullet, PROJECT-STATE payroll paragraph, package 0.3.1
- [ ] Live: pushed, Railway status success, Hemant runs his real sheet through step 3 and checks one row by hand (Commission = POS 1% for that person, Total Gross = old + the three)

## Follow-up - v0.3.2, same day: Excel showed "Â£"
Hemant opened the first real export: every £ read "Â£". Cause: the CSV is UTF-8 but carries no byte-order mark, and Excel on Windows then decodes it as ANSI. Fix: `withBom()` in `src/lib/download.ts`, applied inside `downloadText`, so all four CSV exports (reviews, artist mentions, payroll bonuses, payroll file) start with EF BB BF; `parseCsv` already strips it on re-upload.
- [x] Self-check: mark added once, never doubled, and `parseCsvRows(withBom(toCsv([["Rate"],["£13.50"]])))` round-trips with the £ intact - `npm run check` "selfcheck OK"
- [x] Gate: tsc 0 · eslint 0 · check 0 · clean build 0
- [x] Real download intercepted in the browser (local prod build, admin, Overview → Export CSV, blob captured by hooking `URL.createObjectURL`): type text/csv;charset=utf-8, 332,557 bytes, first bytes `ef bb bf 22 6c 6f 63 61`, startsWithBom true
- [ ] Live: Hemant re-downloads the payroll file and sees £ in Excel

## Follow-up - v0.3.3, same day: two rows uploaded, one row downloaded
Hemant added a second employee to the sheet he had already run once (same filename) and the download still had only the first. Parser ruled out: an Excel-shaped 2-row file parses 2 rows with CRLF or LF, with or without a trailing newline (CR-only gives "No rows found", not one row). Cause (Inferred - the browser does not report it): a file input fires no change event when the same path is picked again, so the page kept the one-row table read the first time. Fix: the input's value is cleared as soon as the file is in hand, so re-picking the same path always re-reads it.
- [x] Parser check: `parseCsv` on a 17-column, 2-row Excel-shaped CSV → 2 rows for CRLF+no trailing newline, CRLF+trailing newline, LF; CR-only → 0 rows (scratchpad/csvtest.mts)
- [x] Browser, local prod build: pick a 1-row file → "1 payroll rows", input value "" after the read; overwrite the same path with 2 rows, pick again → "2 payroll rows", preview shows both names, chips "2 matched · 29 with a bonus but no payroll row · 0 payroll rows with no bonus"
- [x] Gate: tsc 0 · eslint 0 · clean build 0 (self-check unchanged, OK)
- [ ] Live: Hemant re-picks his 2-row sheet after the deploy and the download has both rows

## Follow-up - v0.3.4, same day: "Total Gross must be the sum of the paid components"
Hemant pasted Amber's row: 2,022.57 + 0.00 + 13.79 + 0.00 + 0.00 + 0.00 = 2,036.36 = the Total Gross shown, so that row was right. The reproduction (scratchpad/gross.mts) exposed the real weakness: v0.3.1 moved the OLD Total Gross by the bonus change, so a row whose Total Gross was stale on the way in (copied from another employee: Basic 2,022.57, no commission, Total Gross 2,036.36) came out 2056.59 where the sum of paid columns is 2042.80. Hemant approved the sum formula on 09 Sep and reaffirmed it; v0.3.4 uses it.
Formula (template mode, when the sheet has Total Basic Pay): Total Gross = Total Basic Pay + Bonus + Commission + Influencer + Review + Total Holiday Pay Gross + Travel Allowance, each blank counted as 0, columns the sheet lacks skipped. Salary and Statutory Sick Days are NOT added (Assumed: Salary is not a paid-this-period column on his sheet; Sick Days is a count) - flagged to Hemant. A sheet with the three bonus columns but no Total Basic Pay keeps the v0.3.1 delta behaviour.
- [x] Self-check: copied row → 2238.45 (2022.57 + 156.43 + 29.45 + 30.00), Bonus 50 and Travel 25 added while Statutory Sick Days "3" is not → 1429.39, no-bonus row byte-identical; `grossFormula` sum / delta / null pinned; earlier template asserts unchanged and still green - `npm run check` "selfcheck OK"
- [x] Gate: tsc 0 · eslint 0 · check 0 · clean build 0
- [x] Reproduction after the fix: pasted row → 2036.36 (unchanged, it was already the sum); copied row → 2042.80 = 2022.57 + 20.23
- [x] Browser, local prod build + stub, fictional 5-row template: Hannah 2,022.57 + 156.43 + 29.45 + 0.00 + 0.00 = 2208.45; Mia 1,440.00 + 154.39 + 3.50 = 1597.89; Valentina 2,000.00 + 256.93 + 18.15 = 2275.08; Front Desk untouched; totals row 7181.42; hint names the formula - scratchpad/evidence/step3-sum-1440.png, step3-sum-390.png (390: no page overflow)
- [ ] Live: Hemant confirms whether Salary is ever paid on top of Total Basic Pay (if yes, add it to the sum) and re-runs his sheet

## Follow-up - v0.3.5, same day: Salary
Hemant: "you figure it out". From his row: Rate 13.50 x Hours 149.82 = 2,022.57 = Total Basic Pay, Salary blank - so hourly staff carry their pay in Total Basic Pay and Salary is not a second payment. A salaried person carries Salary instead (Inferred from the sheet's layout). Rule: basic pay = Total Basic Pay when it holds a number, otherwise Salary; never both, so a salaried row whose Basic already equals Salary is not paid twice. Statutory Sick Days stays out (a count of days).
- [x] Self-check: Salary 2,500.00 with blank Basic → 2500 + 215.88 = 2715.88; Salary 2,500.00 with Basic 1,200.00 → 1354.39 (Basic wins, Salary not added) - `npm run check` "selfcheck OK"
- [x] Gate: tsc 0 · eslint 0 · check 0 · clean build 0
- [x] Browser, local prod build + stub, fictional sheet: hourly Hannah Rees 2,022.57 + 156.43 + 29.45 + 0.00 = 2208.45; salaried Boo Prestwich (Salary 2,500.00, Basic blank) 2500 + 113.12 = 2613.12; Front Desk untouched; totals row 5,622.57 → 5921.57 = new sum; chips 2 matched · 29 with a bonus but no payroll row · 2 payroll rows with no bonus · totals row updated; 390: no page overflow, card 343 px - scratchpad/evidence/step3-salary-1440.png, step3-salary-390.png
- [ ] Live: Hemant re-runs his sheet

## Not built, deliberately
- Preserving "£" / thousands separators in rewritten wage cells (Excel reformats on open; the value is what matters).
- Updating a totals row that did not already equal the sum (guessing at a footer is how a wrong number ships).

---

# New studio backfills itself on the next sync — v0.3.6 (02 Oct 2026)

Hemant added Leicester (Place ID ChIJucCSdgBhd0gRtRfhZcIQSEM, panel 11104711654550492780) and it showed no reviews. Diagnosis (Verified): adding a studio never fetches (by design); the last 8 nightly ticks were HTTP 425 (SYNC_MIN_INTERVAL_HOURS 168); and a routine sync uses one window for every studio, `reviews since lastSuccessAt - 48h`, so a new studio's history is never asked for. Only Refresh replies did it, and that refetches every studio. Hemant: "fix it".

- [x] `branchesWithoutReviews()` (src/lib/apify.ts): a configured studio with no stored review by name or by Place ID in the Maps link - self-check: Leicester flagged, Oxford covered via place id under a different title, case-insensitive
- [x] `fetchApifyReviews({ onlyBranches })` - self-check with stubbed fetch: request body placeIds [Leicester], no reviewsStartDate, maxReviews 5000
- [x] Sync route: routine run (not full, no branch, apify store non-empty, lastSuccessAt set) adds `newBranches x backfillMaxReviews()` to projectedReviews before checkGate, then one extra full-history run for those studios under the same lock; one recordRun per actor run; new-review count deduped across runs - source asserts in the self-check
- [x] End to end, local prod build, Apify answered in-process by a preloaded fetch mock (no network, no spend), scratch store with Oxford + Liverpool reviews and lastSuccessAt 22 Sep: cron POST → HTTP 200, window "reviews since 2026-09-20; full history for Leicester", Apify calls [{3 place ids, since 2026-09-20, max 50}, {Leicester only, no date floor, max 5000}], store Oxford 2 · Liverpool 1 · Leicester 3 (incl. a 2025 review), ledger runs 3→5 with history [3, 1]; second sync → exactly 1 Apify call (routine), no repeat backfill
- [x] Add-studio toast now says reviews arrive with the next sync (Sync now or the weekly run) - browser 1440 + 390 (toast 12-363 px of 375, no page overflow) - scratchpad/evidence/toast-1440.png, toast-390.png
- [x] Gate: tsc 0 · eslint 0 · check 0 ("selfcheck OK") · clean build 0
- [ ] Live: Hemant presses Sync now; Leicester shows its review count in the sidebar
