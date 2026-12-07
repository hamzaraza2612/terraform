# Step 0: design pack (phase 1)

Waiting for approval before any React page is built.

| File | What it is |
|------|-----------|
| `00-ui-review.md` | What to keep and what to fix in the current app, ranked by impact |
| `01-personas-and-journeys.md` | 3 personas, their journeys, the pain each step answers, and the metric |
| `02-wireframes.md` | Text wireframes for landing, onboarding, workspace, change review, dashboard |
| `../../packages/design-tokens/tokens.css` | Colour, type, space, radius, elevation and motion tokens (light and dark) |
| `preview.html` | The change-review screen built only from the tokens, with Before / After / Changes-only views |

Open `preview.html` in a browser from this folder (it loads the tokens by relative path).

## Decisions taken in this step

- Keep Geist / Geist Mono (already in the app and close to the brief), not Inter / JetBrains Mono.
- Keep the current look; spend the redesign effort on the diagram (containment layout) and the change review (impact mode).
- Environment badges never use status colours: prod is a filled ink badge, not a red dot.
- One name for findings across the app: "Checks".
