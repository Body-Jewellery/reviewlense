@AGENTS.md

# ReviewLens

Internal review dashboard for Tish Lyon, a five-branch piercing studio. Live on
Railway at `reviewlens-production-be04.up.railway.app`, deployed from `main`.

**Read `docs/PROJECT-STATE.md` before changing anything.** It records the
decisions whose reasoning is not visible in the code — why syncs are
incremental, why the cost gates sit server side, why every date resolves in
Europe/London, and what is still open.

`docs/PROMPT-HISTORY.md` holds every instruction from the build, verbatim and in
order. Read it when you need the reasoning behind a specific past change; it is
long, so do not load it wholesale unless the question calls for it.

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
