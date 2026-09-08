# Claude Code UI source boundary

This directory is a mechanical mirror of `D:\claude-code-src\claude-code-analysis-main\src`.
The copied components, interaction state, prompt input, message surfaces, spinner, status line,
permission UI, question UI, task UI, and local Ink implementation are the runtime source of truth
for Stodex UI migration.

The following upstream services are intentionally not copied or executed: Anthropic account/API
authentication, OAuth, analytics/telemetry, billing/rate-limit backends, remote/bridge/server
transport, AWS integrations, voice/audio, desktop/mobile integrations, and remote marketplace or
managed-settings services. Stodex supplies those data boundaries.

When a required support module is absent from the Claude source dump, it may be mirrored from
`D:\ccb\claude-code-main\src` only as a missing dependency. A CCB file must never replace a
corresponding Claude UI component.
