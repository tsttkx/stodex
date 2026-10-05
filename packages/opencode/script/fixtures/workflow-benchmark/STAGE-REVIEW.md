# Stage review screening

This experiment screens the cost and defect-detection hypothesis before implementing a new coordinator policy. It is **not** an end-to-end Static Workflow benchmark and cannot measure Worker time, delayed rework, concurrency, durability, or production permission/evidence gates.

Run from `packages/opencode`:

```powershell
bun run script/stage-review-screen.ts D:/stodex-tests/<unique-run-name> 3
bun run script/stage-review-screen-report.ts D:/stodex-tests/<unique-run-name>
```

The harness calls the configured `tiaohe/gpt-5.6-luna` with high effort, no automatic retries, a four-minute limit per review and at most five provider turns. Credentials stay in memory and are not written to artifacts. `probe` invokes the actual frozen modules with model-selected inputs. The model receives no shell/filesystem/network tool or oracle access. A new Map is used for every probe.

Both policies receive identical contracts and all three files. Task mode assigns three independent reviewers, one file each; phase mode assigns one reviewer all three files. Calls run serially and policy order alternates per repetition. This controls gateway contention but does not model parallel task reviewers. Artifacts and system text are saved, as are every review's text, tools, model response identifier, timing and provider-reported token usage. Cache tokens are retained; tokens are not a dollar-cost estimate.

Identical context isolates assignment scope, but a production task reviewer may receive a smaller dependency-specific capsule. These percentages must not be extrapolated to that optimized baseline. All task scopes are reviewed even after one finds a defect, to compare the same frozen artifact set; production may stop a dependency chain sooner. `firstDefectMs` additionally reports when the first correctly attributed defect became available. It does not include Worker or repair latency.

Three variants: valid code, a local quantity-validation defect, and a duplicate-SKU inventory defect. An independent oracle executes each variant before review and checks the intended mutations. Oracle answers are never included in prompts or tool results. All runs, including failed calls, remain in results. The scorer requires correct verdict/attribution, concrete reproducer fields and at least one actual execution call; inspect the actual reasons and probes before accepting its scores.

Predeclared screening gate: no false acceptance of seeded defects, no false rejection of valid code, correct owner attribution, and actual execution in every review. Only after this gate passes may lower review time/tokens justify a full prototype. Small synthetic fixtures cannot establish general quality, production readiness, or overall workflow speed. A full prototype still needs the state/recovery and multi-task acceptance matrix in `specs/static-workflow-stage-review.md`.
