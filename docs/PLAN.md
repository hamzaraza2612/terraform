# Bunyaad phase 1 plan

Goal: make Bunyaad the place where anyone on a team can change cloud infrastructure without fear.
Every item below answers a market pain (P1–P6, see `docs/design/01-personas-and-journeys.md`).

## Order of work

| # | Workstream | Pain | Status | Done when |
|---|-----------|------|--------|-----------|
| 0 | Design pack: UI review, personas, wireframes, tokens | all | done | `docs/design/` approved |
| 1 | **Readable canvas**: "Tidy" groups resources into zones (Network, Entry & traffic, Compute, Data & messaging, Security & operations) with labelled frames; plumbing link labels hidden until selected or flagged | P2, P4 | done | Demo design is readable at "Fit" on all 5 clouds; no node overlaps; frames never overlap |
| 2 | **Impact view on the canvas**: one toggle shows create (green), update (amber), delete (red ghost at old position), unchanged dimmed | P2, P6 | done | Every pending change is visible on the board without opening the Changes page |
| 3 | **Change review in plain words**: risk level, one sentence per change, downtime and data-loss warnings, cost before → after, raw plan below | P1, P2, P6 | done | A non-expert can say what a change does and what it costs from the top of the page |
| 4 | Consistency: one name "Checks", score colour by grade band, prod badge not a status colour, no zero-count noise, 7-step type scale | quality | done | UI review items 5–6 closed |
| 5 | Import from GitHub repo (S1): API reads `.tf` files through the GitHub App, client maps them with the existing importer, unmapped types listed | P4 | done (GitHub; GitLab next) | Connect repo → diagram in under 60 s |
| 6 | Engine to TypeScript package with golden-file tests; FORCE RLS | quality | next | Output identical on all 5 clouds |
| 7 | React app on the tokens, page by page | quality | later | Old UI removed |
| 8 | WorkOS, entitlements, GDPR export/delete | sales | later | Needs WorkOS account |

## QA gate for every change

1. `python tools/build.py` then `python tests/qa.py` (browser flows on all 5 clouds) passes.
2. `python tests/qa_ux.py` (new checks for the work above) passes.
3. API tests: `cd apps/api && npm test` with Postgres and `tofu` on PATH (15 tests).
4. Cloud end-to-end: `python tests/e2e_cloud.py` (51 checks: sign-up, projects, runs, tenants, phone layout).
5. Screenshots in light and dark of overview, design, changes reviewed by eye.
6. Keyboard: every new control is a `<button>` with a visible focus ring and `aria-pressed` where it toggles.

## Reusable prompt for an AI engineer on this repo

```
You are working on Bunyaad (repo hamzaraza2612/terraform, branch phase1). Read docs/PLAN.md and
docs/design/ first. Pick the first workstream not marked done. For it:
1. Say which pain (P1–P6) it solves and how we will know it worked.
2. Change the smallest set of files. The UI is src/app.html (+ catalog.js, cloud.js, shell.js),
   built into index.html by tools/build.py. Use the CSS variables already in :root; new colours,
   sizes and radii must come from packages/design-tokens/tokens.css.
3. Add browser checks to tests/qa_ux.py for the new behaviour, then run the full QA gate in
   docs/PLAN.md. Fix every failure before committing.
4. Look at light and dark screenshots of every screen you touched and fix what looks wrong.
5. Commit with a clear message, push, update the Status column in docs/PLAN.md, and report
   what changed, what was checked, and what is left, in plain words.
Never store cloud credentials, never run terraform (use tofu), never auto-apply to prod,
and ask before changing the architecture or prices.
```

## Last QA run (8 Dec 2026, branch phase1)

| Suite | Result |
|-------|--------|
| tests/qa.py (all pages, PR flow, 5 clouds, every service) | pass |
| tests/qa5.py (wiring, labels, architecture rules) | pass |
| tests/qa_conn.py (drag to connect) | pass |
| tests/qa_ux.py (zones, links, impact view, review, naming, import, keyboard; light + dark) | 63/63 |
| tests/test_pricing.py | pass |
| apps/api npm test (Postgres 16 + OpenTofu 1.10.7) | 15/15 |
| tests/e2e_cloud.py (API + browser) | 52/52 |

Not covered yet: screen readers, narrow screens for the new canvas controls, GitLab import.
