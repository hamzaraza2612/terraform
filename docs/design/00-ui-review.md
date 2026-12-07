# UI review of the current app (saas branch, Dec 2026)

Screens checked: Overview, Diagram, Changes, Issues, light and dark, at 1440×900.

## Verdict

The base is good. The look is calm, the navigation is clear (project → environment → tabs), dark mode works,
and "Fix these first" with one-click fixes is the right idea. **We do not need a new look. We need to fix the
two screens that carry the product promise: the diagram and the change review.** Those are where users decide
whether Bunyaad is safe (P2) and whether it understands their infra (P4).

## Keep

- Geist + Geist Mono, warm-grey ground, white cards, one cobalt accent, `light-dark()` tokens.
- Top bar with project and environment switcher; tab navigation per project.
- Health grade with "fix 1 high issue to gain 15 points"; findings with a named fix button.
- Plan summary chips (add / change / destroy) and the "Destructive changes: no data loss" check.

## Fix (by impact)

| # | Problem | Where | Pain | Fix |
|---|---------|-------|------|-----|
| 1 | Diagram is spaghetti: resources are laid out in columns by type, with dozens of crossing edges and truncated edge labels ("Route table as…"). Nobody can read 19 resources, let alone 200. | Diagram, Overview thumbnail | P2, P4 | Nest by containment (region → VPC → subnet → resource). Route edges orthogonally around groups. Show only meaningful edges by default (traffic, data); hide "plumbing" edges (route table associations, subnet groups) behind a toggle. Edge labels on hover. |
| 2 | Change impact is text only. The plan lives on the Changes tab as raw `terraform plan` lines; the diagram shows a tiny "changed"/"new" tag. | Changes, Diagram | P2, P6 | Impact mode on the canvas: green outline = create, amber = update, red = destroy/replace, with a plain sentence per change and a blast-radius highlight. The Changes page leads with the before/after diagram and a risk summary; the raw plan goes below. |
| 3 | The canvas is cramped: the code panel takes the bottom half, and the help popover covers the board on first visit. | Diagram | P2 | Code lives in the right inspector (tab) or a split view the user opens. Onboarding uses a 3-step inline checklist, not a modal over the canvas. |
| 4 | No way in for existing infra. Every journey starts from an empty board or the demo. | Whole app | P4 | "Import from GitHub" is the first option on the new-project screen and on the empty state. |
| 5 | No design scale: 15 different font sizes (10–28 px, including 11.5, 12.5, 13.5) and 10 different corner radii (3–20 px). Every new screen will drift further. | All | quality | Tokens in `packages/design-tokens` (this branch): 7 type sizes, 3 radii, 4 px spacing scale. |
| 6 | Mixed signals: the tab is "Issues" but the page is titled "Security"; the score 81 is green on Overview and red on Issues; the Prod badge uses the red "danger" dot; "0 medium" chips add noise; the plan header says `terraform plan` although runs use OpenTofu. | Overview, Issues, top bar | quality | One name ("Checks"); score colour by grade band only; environment colours that are not status colours (prod = filled ink badge); hide zero counts; say "Plan" and show the `tofu` command only in details. |
| 7 | The overview architecture thumbnail is decoration (grey bars, unreadable). | Overview | P2 | Replace with a live mini-map of the real diagram at containment level (VPCs and tiers), clickable to that area. |

## Not checked yet

Narrow screens, keyboard-only use and screen readers. These go into the step-3 acceptance checks.
