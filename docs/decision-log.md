# Decision log

Append-only record of change sets and the decisions in them. New entries go at the end; a superseded
entry is not rewritten but linked from its successor.

## 2027-01-01 — Etched PCB review: docs in step with the code, two decisions recorded

- **Change set:** PcbFinalReview item 6 (docs out of step with the Etched PCB code). Branch
  `feature/etched-pcb-2-5`, shared uncommitted tree; no commit or PR yet. Driving issue: none recorded.
- **Decisions:**
  - A file whose own board is a PCB is to open with that build moved into its `pcb` layout on load.
    Owner: `planner` (PcbFinalReview). Not yet in code: `src/features/project/load-project.ts` and
    `src/features/layouts.ts` still place such a file in the board slot. Review item 1, owner `engineer`.
  - A resize never changes a copper route: a PCB's traces and vias stay where they are, and a resize
    that would move or drop one asks first or refuses. Owner: `planner` (PcbFinalReview). Not yet in
    code: shrinking a PCB still reroutes its copper silently (`resize-grid.ts`). Review item 2, owner
    `engineer`.
  - Docs fact, not a new decision: the `inEditor` and `editorLayout()` text was removed from the docs.
    Neither exists in the code. The builds are described by `buildPlan`, `keepsWhenEmpty` and the PCB's
    own build order (`layoutBuildPlan()`, `layoutHasBuildPlan()`, `BuildState.plans`).
- **Alternatives rejected:** none recorded. The two decisions are recorded as intent only, so the docs
  describe the code as it is, not as it will be.
- **Pages touched:** `CLAUDE.md` (release list; Builds; Etched PCB; resize rules), `ARCHITECTURE.md`
  (Builds; Etched PCB; resize rules).
- **Open questions:** landing the on-load move and the resize ask-or-refuse (review items 1 and 2) |
  `engineer`. Guide note for two same-side crossing traces with no required connections (review item 12) |
  tech-writer, via the `guide/` page.

## 2027-01-01 — Etched PCB review: the two decisions now in code

- **Change set:** PcbFinalReview items 1, 2 and 5 (the code for the decisions above), with the docs brought
  in step. Supersedes the "not yet in code" wording of the entry above. Branch `feature/etched-pcb-2-5`,
  shared uncommitted tree; no commit or PR yet. Driving issue: none recorded.
- **Decisions:**
  - A file whose own board is a PCB opens with that PCB moved into its `pcb` build on load, over a blank
    perfboard of the same size (`withOwnPcbAsBuild()` in `src/project-file/pcb/own-pcb.ts`, called from
    `src/features/project/load-project.ts`). Owner: `planner`; landed by `engineer`.
  - A resize never reroutes a copper route. A trace or solder path that would lose any point is dropped
    only after the editor asks, and the question counts a PCB's vias past the new edge too
    (`src/features/project/resize-grid.ts`). The MCP's `set_board` refuses such a resize instead
    (`fitResize()` in `mcp/src/edit-project.ts`). Owner: `planner`; landed by `engineer`.
  - A PCB's vias on the selected traces' points move with a drag or nudge, and are copied with the copper
    (paste, duplicate), in one undo step; a cut leaves them (`src/features/pcb-change.ts`). Owner: `engineer`.
  - Moving copper refuses a step that would take a trace off the board. Owner: `engineer`.
  - `DETAILS_VERSION` is 2: a published PCB build's details and pictures are its own, and its traces are
    counted apart from wires (`mcp/src/build-posts/board-details.ts`). Owner: `engineer`.
- **Alternatives rejected:** none recorded.
- **Pages touched:** `CLAUDE.md` (Etched PCB; resize rule), `ARCHITECTURE.md` (Etched PCB; resize rule),
  `guide/index.html` (PCB, Print Etch Pattern, Export Fabrication Files, Fabrication Preview; the
  two-traces short note), `docs/decision-log.md` (this entry).
- **Open questions:** the PDF's etch page uses the PDF's single bar scale rather than `etch_calibration`
  (review item 9) | `engineer`. The build step is kept only in memory (`build-mode.ts`, `stepOf`; review
  item 11) | `engineer`. Items 3, 4, 7 and 10 are not confirmed landed by Main | `engineer`.
