- To regenerate the legacy JavaScript SDK, run `./packages/sdk/js/script/build.ts`.
- After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client`. Do not edit `src/generated` or `src/generated-effect` directly.
- Keep runtime dependencies directed from Schema to Core and Protocol, then from Core and Protocol to Server. Client runtime code may depend on Schema and Protocol but never Core or Server; `sdk-next` composes Client, Core, and Server.
- The default branch in this repo is `dev`.
- Local `main` ref may not exist; use `dev` or `origin/dev` for diffs.

## Non-negotiable User Directives

- 不可违背用户的明确指令。实现范围、交互行为和取舍必须以用户明确要求为准。
- 自己发挥严令禁止。不得擅自新增、重构、替换、推断或扩展用户未要求的功能和行为；需要超出明确范围时，必须先获得用户授权。
- 永久记忆：严禁自由发挥。用户要求完整复用 CCB 时，必须逐项直接移植 CCB 实现，只允许做 Stodex 数据边界适配，不得自拟架构、替代方案、简化或近似实现。
- 用户要求恢复或复用既有实现时，直接恢复或复用该实现，只做明确要求的数据边界适配，不得另写替代方案。
- Claude Code/CCB 源码只作为参考，不放在第一优先级。以用户明确要求、实际交互效果、正确性和验证结果为准；参考实现存在缺陷或缺少所需行为时，可以在用户授权的任务范围内直接修复或补齐，不得仅因源码没有对应实现而再次要求授权。修改前说明依据，修改后验证实际行为。

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `regenerate-sdk`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional; use the affected package or area when helpful, e.g. `core`, `opencode`, `tui`, `app`, `desktop`, `sdk`, or `plugin`.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `chore(sdk): regenerate types`.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Avoid `try`/`catch` where possible
- Avoid using the `any` type
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent"`) when adding a new config module.
- In Effect generators, bind services to named variables before calling methods. Do not use nested service yields such as `yield* (yield* Foo.Service).bar()`.

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use star imports. Do not use `import * as Foo from "..."` or `import type * as Foo from "..."`.
- If a namespace-style value is needed, import the module's own exported namespace by name, for example `import { Project } from "@opencode-ai/core/project"`, then reference `Project.ID`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Avoid inline chains such as `await import("./module").then((mod) => mod.value())` or `(await import("./module")).value()`. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```ts
// Good
export function loadThing(input: unknown) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input: unknown) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Do not return `Effect` from helpers unless they actually perform effectful work. Synchronous parsing, validation, and option building should stay synchronous.
- Prefer Effect schema helpers such as `Schema.UnknownFromJsonString` and `Schema.decodeUnknownOption` over manual `JSON.parse` wrapped in `Effect.try` when parsing untrusted JSON strings.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

### Schema Definitions (Drizzle)

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

## Testing

- Avoid mocks as much as possible, you shouldn't be using globalThis.\* at all unless it's the only option.
- Test actual implementation, do not duplicate logic into tests
- Tests cannot run from repo root (guard: `do-not-run-tests-from-root`); run from package dirs like `packages/opencode`.

## Type Checking

- Always run `bun typecheck` from package directories (e.g., `packages/opencode`), never `tsc` directly.

## V2 Session Core

- Keep durable prompt admission separate from model execution. `SessionV2.prompt(...)` admits one durable `session_input` row before scheduling advisory `SessionExecution.wake(sessionID)` unless `resume: false` requests admit-only behavior. The serialized runner promotes admitted inputs into visible user messages at safe boundaries.
- Reusing a Session ID adopts the existing Session. Reusing a prompt message ID reconciles an exact retry only when Session, prompt, and delivery mode match; conflicting reuse fails. Historical projected prompts lazily synthesize promoted inbox records during exact retry.
- Keep `SessionExecution` process-global and Session-ID based. Its local implementation owns the process-local Session coordinator and discovers placement through `SessionStore` plus `LocationServiceMap.get(session.location)` only when a drain starts; no layer should take a Session ID. V2 interruption targets the active process-local ownership chain for that Session; idle or missing interruption is a no-op.
- Keep `SessionRunner`, model resolution, tool registry, permissions, and filesystem Location-scoped. Omitted `Location.workspaceID` means implicit-local placement; explicit workspace identity remains reserved for future placement semantics.
- Preserve one explicit `llm.stream(request)` call per provider turn and reload projected history before durable continuation. Do not bridge through legacy `SessionPrompt.loop(...)` or delegate orchestration to an in-memory tool loop.
- Keep local Session drains process-local until clustering is implemented. `SessionRunCoordinator` joins explicit same-Session resumes, coalesces prompt wakeups, and allows different Sessions to run concurrently. Advisory wakes drain eligible durable inbox rows only; post-crash continuation recovery requires a separate explicit design before it may retry provider work. A drain has no durable identity or transcript boundary.
- Keep delivery vocabulary explicit. Prompts steer by default and promote at the next safe provider-turn boundary while the current drain requires continuation. An explicit `queue` input remains pending until the Session would otherwise become idle; promote one queued input at that boundary, then reevaluate continuation before promoting another. Promoting any new user input resets the selected agent's provider-turn allowance; a batch of steers resets it once.
- Keep EventV2 replay owner claims separate from clustered Session execution ownership.
- Keep the System Context algebra, registry, and built-ins in `src/system-context`; keep Context Source producers with their observed domains, and keep Session History selection plus Context Epoch persistence Session-owned.

## CCB UI Migration

- After every context compaction, reload this `AGENTS.md` before continuing work.
- Treat CCB UI as a reference, not an overriding requirement. Preserve explicitly requested behavior and fix defects within the user's task scope even when CCB has the same defect or lacks the required behavior.
- Use `D:\ccb\claude-code-main` as a UI reference where it meets the requested behavior. Correct or adapt it where actual behavior or performance is deficient.
- Evaluate CCB implementations before reuse. Prefer correct interaction, scrolling, rendering performance, and regression coverage over copying upstream code unchanged.
- Never use a "minimal fix" or "minimal test" strategy as justification for reducing implementation or verification quality. Keep the investigation focused and cover the requested interaction, performance boundaries, and adjacent regressions thoroughly.
- Keep changes within the user's requested UI behavior. Corresponding CCB code may be corrected or extended when needed; its existence does not make its behavior authoritative.
- Do not copy or add features Stodex does not use, including AWS integrations, voice/audio capture, and similar non-UI services or their dependencies.
- Keep investigation narrowly scoped to the migration task. Do not perform broad or repeated research that slows down the session or the UI.
- `@` completion is the CCB current-directory file/folder picker. It must never include agents.
- `/agents` is the CCB-style subagent manager, not the legacy OpenCode primary-mode selector. Do not restore the `Select agent` search dialog or the `main`/`build` agent categories and prompts.
- The `/agents` list starts with `Create new agent`, explains the empty custom-agent state, and then shows real built-in agents with their effective model and inheritance source.
- Selecting any agent opens the CCB secondary menu with `Current model`, `Edit Model`, `View Definition`, and `Back`. Model changes must persist for that agent in the current-directory configuration.

## Workflow UI And Permission Task

- After every context compaction, reread this section and `C:\Users\PC\Downloads\workflow-ui-design-v2-permissions.md` completely before continuing.
- Treat the existing Stodex coordinator pipeline/state machine as **Static Workflow**. Adapt its naming and UI to the workflow design, but do not change its current agent permissions, coordinator dispatch permissions, evidence gates, or role isolation; preserving pipeline throughput and reliability is mandatory.
- Treat the existing model-generated JavaScript workflow engine as **Dynamic Workflow**.
- Static Workflow and Dynamic Workflow share the workflow list/detail UI vocabulary, but remain distinct execution systems and orchestration sources.
- Use `/workflow` as the only Workflow panel command. Do not restore separate `/pipeline` or `/workflows` UI commands.
- Reuse `D:\ccb\claude-code-main\src\workflow\panel` (mirrored under `packages/tui/src-ccb/workflow/panel`) as the Workflow UI implementation source, adapting only the Static/Dynamic data boundary and the approved three-page hierarchy.
- The third-level Agent page loads the real child-session transcript inside the Workflow panel; Enter opens it and Left/Esc returns to the Workflow detail without switching the host session.
- Dynamic Workflow must not use the Static Workflow state-machine roles (`intake`, `architect`, `scheduler`, `worker`, `reviewer`); use ordinary roles such as `general`, `explore`, `plan`, or project-defined agents.
- `/agents` must close from its first page with one `Esc`. Show `intake`, `architect`, `scheduler`, `worker`, and `reviewer` in a separate `Static Workflow agents` group; these entries are configurable there but remain unavailable to Dynamic Workflow execution.
- `/workflow` defaults to active runs and provides a history entry for completed, failed, killed, and stopped runs belonging to the current session. Resuming that session restores its available history; a fresh session must not inherit another session's runs. The history UI has no separate expiry timer. Completed footer rows remain for 30 seconds after observing completion, and stay visible while selected or being viewed. Footer expiry must not delete run data or saved workflow scripts.
- `/workflow` opens the compact Workflow list dialog. Only this list uses `h` to toggle active/history runs; selecting a run with Enter/Right opens its Phases page. Back from a run opened through this list returns to the same list. Footer and Background task entries retain their own direct-entry return destinations.
- Give newly authored Workflows a short English lowercase kebab-case name and an independent one-sentence description in the conversation's language. Dynamic Workflow uses meta.name plus description; an outer title must not override its name. Static Workflow uses label plus description. Keep generated run/session IDs separate from these display names.
- Workflow names, phase names, and Agent labels use short meaningful English. Descriptions, prompts, and results may use Chinese or English according to the conversation. Static task titles supply Agent labels and declared phase names must reach the UI instead of being replaced with numeric IDs.
- Interactive Dynamic Workflow launch must publish a real `workflow.start` permission request to the TUI, including when the TUI uses a shared daemon. Never surface the internal `permission_required` JSON or approval hash as the user interaction.
- Audit the design document's permission system before implementation. Produce an explicit permission precedence model that preserves Static Workflow behavior and prevents interactive permission modes from slowing or disabling its programmatic subagents.
- Workflow JavaScript must not gain filesystem, shell, network, MCP, environment, or process access outside the Agent tool permission boundary. Treat this as an enforced security requirement, not a prompt convention.
- The permission audit has been accepted by the user. Implement the approved design: keep Static Workflow permissions unchanged, and apply the reviewed launch authorization, deny-dominant capability intersection, session-scoped grants, isolated script execution, and finite run-budget rules to Dynamic Workflow.
