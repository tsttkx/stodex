# Stodex model runtime — OMP port

This document replaces the earlier proposed model-runtime redesign. The user requested reuse of the local OMP implementation. The implementation source, update procedure and precise adaptation boundaries are in [packages/omp/README.md](../../packages/omp/README.md).

## Data flow

    models.dev + Stodex config
                ↓
    Core catalog + OMP buildModel/compat rules
                ↓
    explicit provider/model overrides and variant overlays
                ↓
    resolved capabilities / thinking / limits / wire metadata
                ├── SessionRunnerModel → existing LLM transports
                └── config/providers → TUI model / effort / context display

A second OMP registry is not created. Core retains catalog ownership and credential resolution. OMP identity and host policy is computed at catalog composition; request building reads the resulting metadata.

## Model and effort behavior

The schema carries reasoning capability, thinking mode, supported efforts, default effort, wire effort mapping, optional budget/routing metadata, requestModelId, compatibility and omitMaxOutputTokens. User overrides remain last. Partial capability settings preserve unspecified tools and modalities. Later policy changes cannot erase earlier explicit variant settings or revive a disabled variant.

On model selection, the target model's configured default takes priority. Otherwise the current level is clamped using OMP's supported-effort rules. The resolved value is sent through Stodex's existing model-switch API and shown below the prompt. Models requiring reasoning clamp none to their supported default/minimum. Models that support turning it off use the provider-specific off dialect.

The request adapters use the OMP OpenAI dialect resolver, including host-specific wire effort mappings, Qwen template switches, GLM thinking switches, compatible tool-choice handling, max_tokens/max_completion_tokens selection, provider caps and OpenRouter default-cap omission. Anthropic adaptive effort and token-budget thinking use OMP's modes and output fallback budget. Credentials never become model JSON in the provider request or TUI projection.

## Context and compaction

Context budget no longer reserves a model's advertised maximum possible output as if every response would use it. OMP resolves the reserve, including the distinction between an omitted default and an explicitly supplied value. The usual reserve is max(16384, 15% of context); small or impossible windows use OMP's proportional fallback. Stodex's separate input limit remains an additional cap. Unknown/nonpositive context has no fabricated percentage or automatic-compaction threshold.

Automatic compaction uses the greater of provider-reported recent usage and the local stored-context estimate, with OMP's threshold. A compaction boundary prevents old provider usage from triggering another compaction immediately.

The summary path uses OMP's prompts and full-conversation window planning. Multiple windows carry the previous summary forward. Context overflow reduces the window budget and replans instead of dropping entire old rounds. A single oversized serialized message is truncated according to OMP's own clamping rule. A failed, cancelled, empty or incomplete summary does not replace durable history.

Stodex retains compaction progress events, hooks, transcript links, restoration attachments and the existing Session Memory shortcut. Static Workflow permissions, coordinator dispatch, role isolation and execution state machines are unchanged.

## Boundaries

This ports the model-policy, effort/request and compaction implementation. It does not replace Stodex's CLI, interactive UI, session store, provider authentication or workflow engines with OMP's application. Additional OMP transports and native family tokenizers are not enabled. Summary strict counting currently uses the lazy o200k JS fallback; provider feedback handles counting mismatches.

Each `models[]` entry may set two optional positive integer token counts:

```jsonc
{
  // Other model API fields remain as configured.
  "contextWindow": 200000,
  "autoCompactTokens": 160000
}
```

`contextWindow` overrides the catalog context window. `autoCompactTokens` triggers automatic compaction at the current full request context size; it is not cumulative session usage or the target summary size. It takes precedence over the global reserve setting. Omitted fields retain existing catalog and compaction defaults. Global `compaction.auto: false` still disables automatic compaction and retains manual-compaction headroom.

The threshold must not exceed the effective input cap or OMP's safe default threshold for the configured window. For a 200,000-token window without a smaller input cap, the maximum is 170,000. Invalid values produce a model-specific configuration error. These local settings never enter provider request JSON. Model switches resolve the new model's limits on the next request; `/context` describes the limits captured for the actual request being inspected.
