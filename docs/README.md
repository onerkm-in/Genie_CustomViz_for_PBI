# Documentation Map

This repository now separates active project documentation from archived reference material.

## Start here

- [`../README.md`](../README.md) - project overview, setup, packaging, and support/legal links
- [`reviews/CODE_REVIEW_2026-04-18.md`](./reviews/CODE_REVIEW_2026-04-18.md) - detailed code review findings, fixes, and residual risks
- [`reviews/VERIFICATION_REPORT.md`](./reviews/VERIFICATION_REPORT.md) - current repo review after cleanup
- [`reviews/FEATURE_LINEAGE.md`](./reviews/FEATURE_LINEAGE.md) - feature-by-feature lineage across runtime code, config, and report assets

## Active project docs

- [`../HANDOVER.md`](../HANDOVER.md) - historical implementation handover with current-state caveats at the top
- [`./archive/MICROSOFT_FIRST_WHITEBOARD_REFERENCE.md`](./archive/MICROSOFT_FIRST_WHITEBOARD_REFERENCE.md) - archived whiteboard reference (superseded by `SOLUTION_BLUEPRINT_V1.md`)
- [`../SOLUTION_BLUEPRINT_V1.md`](../SOLUTION_BLUEPRINT_V1.md) - target solution blueprint
- [`../powerbi-sandbox/README.md`](../powerbi-sandbox/README.md) - sandbox workflow for PBIP validation

## Archived material

- [`archive/README.md`](./archive/README.md) - what was archived and why
- `archive/reference-bundle/genieChatVisual-files/` - superseded design/reference bundle formerly stored under `genieChatVisual/files`
- `archive/reports/VERIFICATION_REPORT_2026-04-18_spec-gap-audit.md` - original spec-gap audit kept for historical context

## Repository hygiene

Generated Power BI caches, webpack reports, and `pbiviz` temp output are intentionally excluded from source control. Proxy feedback logs remain under `outputs/`, which is also git-ignored.
