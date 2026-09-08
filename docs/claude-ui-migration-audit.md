# Claude Code UI migration audit

This is the file-level audit index for the active Stodex TUI migration. It records source priority and runtime status; it is intentionally not a completion claim.

## Source priority

1. `D:\claude-code-src\claude-code-analysis-main\src`
2. `D:\ccb\claude-code-main\src` when the Claude analysis tree has no usable UI implementation
3. `packages\tui\src-ink` is the Stodex runtime boundary. `packages\tui\src-ccb` is the CCB mirror and reference tree.

Only data-boundary adaptations and removal of unsupported official-service integrations are allowed. A component that is copied but not reachable from `packages/tui/src-ink/index.tsx` → `state.tsx` → `app.tsx` is not considered integrated.

## Inventory snapshot

| Claude source area | Files | Runtime audit state |
| --- | ---: | --- |
| `components` | 389 | Core transcript, prompt, permission, task, spinner, agent, workflow, help, and message surfaces are adapted into the runtime; service-only components remain excluded or pending boundary review. |
| `commands` | 207 | Same-name local commands are exposed through the CCB picker where a Stodex boundary exists. Official-service commands (voice, desktop, login, remote, bridge, analytics-only flows, etc.) are not fabricated. |
| `tasks` | 12 | Agent/task model and dialogs are runtime-connected; child-session event and elapsed-time paths are under regression coverage. |
| `state` | 6 | Stodex state is the data boundary; Claude/CCB interaction semantics are reused without replacing Static Workflow permissions. |
| `keybindings` | 14 | CCB/Claude keybinding names are routed through the Stodex keybinding bridge. |
| `screens` | 3 | Full-screen transcript/detail paths are runtime-connected through `Ctrl+O` and workflow child transcript navigation. |
| `ink` | 96 | Ink primitives are reused where supported by `@anthropic/ink`; official-service-only runtime hooks are excluded. |
| `utils` | 564 | UI utilities are copied selectively by dependency closure; service/network utilities are not pulled into the TUI. |

## Direct message-surface mapping

The following Claude/CCB message surfaces are now reachable from the Stodex transcript. Their visual structure is copied from `D:\ccb\claude-code-main\src\components\messages`; only the mailbox text parser is adapted to Stodex persisted text parts.

| CCB source | Stodex runtime | Boundary status |
| --- | --- | --- |
| `components/messages/UserTeammateMessage.tsx` | `packages/tui/src-ink/messages/UserTeammateMessage.tsx` | direct UI reuse; supports plain teammate, completed task, hidden idle/terminated, plan approval, shutdown, and task assignment |
| `components/messages/PlanApprovalMessage.tsx` | `packages/tui/src-ink/messages/PlanApprovalMessage.tsx` | direct UI reuse; Stodex JSON mailbox parser |
| `components/messages/ShutdownMessage.tsx` | `packages/tui/src-ink/messages/ShutdownMessage.tsx` | direct UI reuse; no filesystem/mailbox service copied |
| `components/messages/TaskAssignmentMessage.tsx` | `packages/tui/src-ink/messages/TaskAssignmentMessage.tsx` | direct UI reuse; no task-store mutation in the renderer |
| `utils/teammateMailbox.ts` parsing contracts | `packages/tui/src-ink/claude/teammateMailbox.ts` | pure data-boundary adapter; no CCB mailbox I/O, network, or process services |

The remaining source files in `components/messages` are tracked as pending or service-dependent; they must not be marked copied merely because a similarly named Stodex component exists.

## Runtime acceptance currently covered

- Startup prompt admission is retained while bootstrap is pending.
- V2 text/reasoning/tool events drive the Claude spinner and transcript.
- Child-session events without a routed directory are accepted only when they are related to the active host session.
- Child Agent elapsed time is anchored to the child session creation time, not the parent Task completion time.
- `/agents`, `/workflow`, background task detail, child transcript return, task stop (`x`), permission dialogs, questions, `Ctrl+O`, prompt history, file completion, and Claude command picker are covered by TUI tests.
- Real PTY acceptance observes model selection, prompt submission, thinking/responding spinner, elapsed time, token count, permission footer, and `PTY_OK` response.
- Structured teammate transcript messages render the CCB plan approval, shutdown, and task assignment surfaces.

## Known audit boundary

The source trees contain official-service integrations (Anthropic account login, cloud/remote sessions, voice/audio, desktop handoff, analytics, updater, and service-specific sandbox/bridge flows). Those are intentionally not copied into Stodex as fake implementations. Each excluded path must still be recorded against its Claude source path before the migration goal can be marked complete.
