# Wireframes (text) for the 5 key screens

Layout grid: 1440 px reference, 12 columns, 24 px gutters, content max 1200 px except the workspace (full bleed).
Tokens referenced are in `packages/design-tokens/tokens.css`.

## 1. Landing page

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Bunyaad                       Product  Pricing  Docs          Sign in  [Start free]│
├──────────────────────────────────────────────────────────────────────────────┤
│  Change your cloud without fear.                                              │
│  See your infrastructure, know what a change will do and cost,                │
│  and ship it as a reviewed pull request. 5 clouds. Terraform and OpenTofu.    │
│                                                                               │
│  ┌───────────────────────────────────────────────┐  [See my infra →]          │
│  │ github.com/your-org/your-infra-repo           │                            │
│  └───────────────────────────────────────────────┘  or try a sample repo      │
│                                                                               │
│  ┌──────────────── live demo canvas (the real product, read-only) ─────────┐ │
│  │  rendered diagram of the sample repo, with impact mode toggled on        │ │
│  └──────────────────────────────────────────────────────────────────────────┘ │
│  3 columns: "See it" · "Know the impact" · "Ship it safely" (each a real UI crop)│
│  Pricing strip · Security strip (no cloud keys stored) · Footer                │
└──────────────────────────────────────────────────────────────────────────────┘
```
- The hero input works without an account for public repos (rate-limited); private repos ask for sign-in.

## 2. Onboarding (new project)

```
┌ Create a project ─────────────────────────────────────────────── step 1 of 3 ┐
│  How do you want to start?                                                   │
│  ┌────────────────────────┐ ┌────────────────────────┐ ┌──────────────────┐ │
│  │ ⌥ Import from GitHub   │ │ ▦ Start from blueprint │ │ ＋ Empty board   │ │
│  │ Recommended. See your  │ │ Web app + DB, static   │ │ Pick a cloud and │ │
│  │ existing Terraform.    │ │ site, Kubernetes…      │ │ draw.            │ │
│  └────────────────────────┘ └────────────────────────┘ └──────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
step 2 (import): repo list → folder picker (auto-detected root modules) → environments detected from tfvars
step 3: progress list "Reading 14 files · Mapping 63 resources · Pricing · Checks" → opens the workspace
```
- Unmappable resources are listed, never silently dropped ("3 resources use a provider we don't support yet").

## 3. Workspace (designer)

```
┌ Bunyaad / acme-shop ▾ / [PROD] ▾ ─────────────── ⌘K Search or add ─── ? (AR) ┐
├──────────┬───────────────────────────────────────────────────┬────────────────┤
│ Library  │  canvas                                           │ Inspector      │
│ Layers   │  ┌ us-east-1 ───────────────────────────────────┐ │ web-db         │
│          │  │ ┌ main-vpc ─────────────────────────────────┐│ │ RDS PostgreSQL │
│ search   │  │ │ ┌ public ──────┐  ┌ private ─────────────┐││ │ ─────────────  │
│ Network  │  │ │ │ [LB]─────────┼─▶│ [web ×2]──▶[web-db] │││ │ Properties     │
│ Compute  │  │ │ └──────────────┘  └──────────────────────┘││ │ Code           │
│ Data     │  │ └────────────────────────────────────────────┘│ │ Cost  $48.20  │
│ …        │  └───────────────────────────────────────────────┘ │ Checks ✓ 2 ⚠1 │
│          │  node badges: $ cost · ✓/⚠ checks · ↻ drift      │ History        │
│          │                                    [minimap]      │                │
├──────────┴───────────────────────────────────────────────────┴────────────────┤
│ ● 2 unsaved changes   $150.40/mo (+$24.80)   Checks: 1 high   [Review change →]│
└──────────────────────────────────────────────────────────────────────────────┘
```
- Containment layout (region → VPC → subnet) with orthogonal edges; "plumbing" edges hidden by default.
- Code is a tab in the inspector, or ⌘\ for a split view (canvas | code, synced both ways).
- Empty state: blueprint gallery + "Import from GitHub".
- The bottom bar is always visible; "Review change" is the only primary button on the screen.

## 4. Change review

```
┌ Review change · acme-shop · PROD ───────────────────────────── [Open pull request]┐
│ Risk: LOW    +2 create   ~1 update   −0 destroy    +$24.80/mo    Checks: pass │
├──────────────────────────────────────────────────────────────────────────────┤
│ In plain words                                                               │
│  • Adds a Redis cache (sessions) in the private subnets. Not reachable from  │
│    the internet.                                                             │
│  • Opens port 6379 from web-sg to the cache. Nothing else can reach it.      │
├───────────────────────────── before | after ─────────────────────────────────┤
│   [diagram, unchanged parts dimmed]  │  [diagram, green/amber/red outlines]  │
├──────────────────────────────────────────────────────────────────────────────┤
│ ▸ Code diff (3 files)   ▸ Checks (12 passed)   ▸ Cost detail   ▸ Raw plan    │
└──────────────────────────────────────────────────────────────────────────────┘
```
- Destroy/replace of a stateful resource (DB, bucket, volume) sets Risk: HIGH and needs a typed confirmation.
- The same summary, a PNG of the after-diagram, cost and checks go into the PR comment.

## 5. Project dashboard

```
┌ acme-shop ───────────────────────────────── [Open designer] [Review changes 3]┐
│ ┌ Health B · 81 ┐ ┌ Checks 1 high ┐ ┌ $150/mo · 50% of budget ┐ ┌ Drift: none ┐│
│ ┌ Environments ───────────────────────────────────────────────────────────┐  │
│ │ dev   $22/mo   ✓   last change 2h ago by Ayesha                          │  │
│ │ prod  $150/mo  ⚠1  last change 3d ago by Ali  · PR #12 merged            │  │
│ └──────────────────────────────────────────────────────────────────────────┘  │
│ ┌ Fix these first ─────────────┐ ┌ Mini-map (live, by VPC/tier) ───────────┐  │
│ ┌ Cost trend (30 days) ────────┐ ┌ Recent activity ─────────────────────────┐  │
└──────────────────────────────────────────────────────────────────────────────┘
```
- Zero counts are hidden; health colour comes from its grade band only.
