# OMP model runtime port

This package vendors the model-policy and compaction logic requested for Stodex. The reviewed source is the local oh-my-pi tree at D:\oh-my-pi-main\oh-my-pi-main. Source SHA-256 values and boundary adaptations are recorded in upstream.json; the upstream MIT license is retained in LICENSE.

## Copied source

- packages/catalog/src: buildModel, identity/host/compatibility rules, effort support, default selection, wire remapping and model routing. Catalog resolution runs when the Core catalog is composed, never during a scroll or individual provider request.
- packages/ai/src: shared OpenAI effort/disable dialects and output-token selection; Anthropic thinking budgets and output fallback allocation.
- packages/agent/src/compaction: reserve/threshold calculation, summary prompts, window planning, iterative summary folding, context-overflow replanning and boundary escaping.

script/sync.ts copies the catalog dependency closure and extracts the original declarations and summary loop through TypeScript's AST. It is an explicit maintenance command, not a startup action:

    bun run packages/omp/script/sync.ts D:/oh-my-pi-main/oh-my-pi-main

## Stodex boundaries

Core retains its location-scoped catalog, config layering, credentials and durable session execution. Models.dev remains the catalog input. Explicit Stodex model/provider settings are applied after OMP defaults; variant overlays are applied after policy changes. The TUI receives a projection of that execution catalog.

runtime.ts adapts the Stodex serializable model contract and its existing none spelling. protocol.ts passes already-resolved metadata into the copied functions. The connected HTTP transports are Stodex's existing OpenAI Responses, OpenAI Chat Completions and Anthropic Messages implementations. This does not add OMP's other provider transports or authentication systems.

Summary generation uses OMP's fold/replan loop, with Stodex message serialization and provider streaming callbacks. Local corrections split underestimated windows at message boundaries and verify the token budget after truncating a single oversized message. Durable history is changed only after a complete summary. Existing transcript paths, hooks, restoration attachments, progress events and the Session Memory shortcut remain Stodex-owned.

summary-tokenizer.ts lazily loads gpt-tokenizer's o200k fallback, as exercised by OMP's native-tokenizer benchmark. The cheap UTF-8 bounds are copied from OMP. Family-specific native tokenizers are outside this port; provider context-overflow feedback still replans summary windows. Token tables do not load at TUI startup.

The compaction settings adapter uses Stodex's existing auto/buffer/keep configuration. OMP's fixed-token and percentage helpers are vendored but do not introduce additional Stodex configuration keys.

## Verification

Run tests from package directories. Relevant suites include omp/test/runtime.test.ts, core/test/omp-model-runtime.test.ts, core/test/config/provider.test.ts, core/test/plugin/models-dev.test.ts, core/test/session-compaction.test.ts, the compaction/overflow cases in core/test/session-runner.test.ts, stodex/test/server/omp-model-catalog.test.ts, and the effort/model/context tests in tui/test.

The explicit sync command overwrites vendored sources. Retain the local summary-budget corrections and own-property validation in catalog/compat/apply.ts when updating the snapshot; runtime.test.ts and compat.test.ts cover those regressions. Upstream fingerprints identify the imported source, not a claim that locally corrected files remain byte-identical.

Stodex additionally treats models.dev's explicit effort ranges as authoritative over name-based inference, including when a configured endpoint changes protocol. Unsupported explicit efforts are rejected, never clamped to a lower level. Only documented aliases may resolve to another supported spelling. The legacy Haiku budget rule in `catalog/compat/rules.json` is limited to pre-4.7 revisions so it cannot conflict with the modern adaptive rule. Preserve these corrections when syncing; Core's catalog/runtime tests and the TUI effort tests cover the boundaries.

Provider request tests prepare the actual HTTP body without making paid provider calls. TUI interaction tests validate selection and displayed settings; they do not measure real terminal scroll frame rates.

## Validation record

Validated locally with Bun 1.3.14:

| Suite | Passed |
| --- | ---: |
| OMP policy/budget/fold tests | 5 |
| Core catalog, configuration and prepared request regressions | 65 |
| Durable session compaction/overflow regressions | 27 |
| Existing Anthropic, OpenAI Chat and Responses protocol suites | 128 |
| TUI effort, model picker, context and compact-progress tests | 29 |
| HTTP execution-catalog projection | 1 |
| Total | 255 |

Package typechecks passed for omp, schema, llm and core. Both legacy SDK and Client generation completed. Thirty upstream source fingerprints were verified; unadapted catalog files match the original bytes.

The TUI full typecheck remains blocked by pre-existing errors in the copied UI/Ink code; its log has no diagnostics for the changed effort/model-state modules. The stodex full typecheck did not complete during the memory-limited run. The focused HTTP test initially exhausted memory while that check was running and passed when rerun after it ended. Two unrelated doctor/config-update HTTP cases timed out in that same resource-constrained run. These are not reported as passing whole-project checks.

No live paid provider requests were made. Start a new Stodex process to load the source changes.
