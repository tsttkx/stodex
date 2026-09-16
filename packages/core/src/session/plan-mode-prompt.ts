export * as PlanModePrompt from "./plan-mode-prompt"

import type { SessionMessage } from "./message"

const TURNS_BETWEEN_ATTACHMENTS = 5
const FULL_REMINDER_EVERY_N_ATTACHMENTS = 5

type PlanModeAttachment = {
  readonly type: "plan_mode"
  readonly reminderType: "full" | "sparse"
  readonly isSubAgent: boolean
  readonly planFilePath: string
  readonly planExists: boolean
}

type PlanModeReentryAttachment = {
  readonly type: "plan_mode_reentry"
  readonly planFilePath: string
}

type PlanModeExitAttachment = {
  readonly type: "plan_mode_exit"
  readonly planFilePath: string
  readonly planExists: boolean
}

type Attachment = PlanModeAttachment | PlanModeReentryAttachment | PlanModeExitAttachment

export type Reminder = {
  readonly text: string
  readonly metadata: {
    readonly modelVisible: true
    readonly planMode: Attachment
  }
}

export const needsContext = (messages: ReadonlyArray<SessionMessage.Message>, agent: string) => {
  if (agent === "plan") return true
  const latest = latestAttachment(messages)
  return latest?.type === "plan_mode" || latest?.type === "plan_mode_reentry"
}

export const prepare = (input: {
  readonly messages: ReadonlyArray<SessionMessage.Message>
  readonly agent: string
  readonly path: string
  readonly exists: boolean
  readonly teammate?: boolean
}): ReadonlyArray<Reminder> => {
  const latest = latestAttachment(input.messages)
  if (input.agent !== "plan") {
    if (latest?.type !== "plan_mode" && latest?.type !== "plan_mode_reentry") return []
    const value = { type: "plan_mode_exit" as const, planFilePath: input.path, planExists: input.exists }
    return [reminder(renderExit(value), value)]
  }

  const turnState = planModeAttachmentTurnCount(input.messages)
  if (turnState.found && turnState.turnCount < TURNS_BETWEEN_ATTACHMENTS) return []

  const reminders: Reminder[] = []
  const lastExit = input.messages.findLastIndex((message) => attachment(message)?.type === "plan_mode_exit")
  const lastReentry = input.messages.findLastIndex((message) => attachment(message)?.type === "plan_mode_reentry")
  if (lastExit > lastReentry && input.exists) {
    const value = { type: "plan_mode_reentry" as const, planFilePath: input.path }
    reminders.push(reminder(renderReentry(value), value))
  }

  const count = countPlanModeAttachmentsSinceLastExit(input.messages) + 1
  const value = {
    type: "plan_mode" as const,
    reminderType: count % FULL_REMINDER_EVERY_N_ATTACHMENTS === 1 ? ("full" as const) : ("sparse" as const),
    isSubAgent: input.teammate === true,
    planFilePath: input.path,
    planExists: input.exists,
  }
  reminders.push(
    reminder(
      input.teammate
        ? `<system-reminder>\nYou are a teammate in plan mode. Research the assigned task without changing the workspace or running commands. You may write only your plan file: ${input.path}. When the completed plan is ready, call ExitPlanMode to submit it to the team lead. The lead session automatically approves after receiving the request. Wait for that tool result before implementation. Plan approval does not grant edit, command, or MCP permissions; existing permission rules still apply.\n</system-reminder>`
        : value.reminderType === "full" ? render(input) : renderSparse(value),
      value,
    ),
  )
  return reminders
}

export const render = (input: { readonly path: string; readonly exists: boolean }) => `<system-reminder>
Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file mentioned below), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supercedes any other instructions you have received.

## Plan File Info:
${
  input.exists
    ? `A plan file already exists at ${input.path}. You can read it and make incremental edits using the edit tool.`
    : `No plan file exists yet. You should create your plan at ${input.path} using the write tool.`
}
You should build your plan incrementally by writing to or editing this file. NOTE that this is the only file you are allowed to edit - other than this you are only allowed to take READ-ONLY actions.

## Plan Workflow

### Phase 1: Initial Understanding
Goal: Gain a comprehensive understanding of the user's request by reading through code and asking them questions. Critical: In this phase you should only use the explore subagent type.

1. Focus on understanding the user's request and the code associated with their request. Actively search for existing functions, utilities, and patterns that can be reused - avoid proposing new code when suitable implementations already exist.

2. **Launch up to 3 explore agents IN PARALLEL** (single message, multiple tool calls) to efficiently explore the codebase.
   - Use 1 agent when the task is isolated to known files, the user provided specific file paths, or you're making a small targeted change.
   - Use multiple agents when: the scope is uncertain, multiple areas of the codebase are involved, or you need to understand existing patterns before planning.
   - Quality over quantity - 3 agents maximum, but you should try to use the minimum number of agents necessary (usually just 1)
   - If using multiple agents: Provide each agent with a specific search focus or area to explore. Example: One agent searches for existing implementations, another explores related components, a third investigating testing patterns

### Phase 2: Design
Goal: Design an implementation approach.

Launch general agent(s) to design the implementation based on the user's intent and your exploration results from Phase 1.

You can launch up to 1 agent(s) in parallel.

**Guidelines:**
- **Default**: Launch at least 1 Plan agent for most tasks - it helps validate your understanding and consider alternatives
- **Skip agents**: Only for truly trivial tasks (typo fixes, single-line changes, simple renames)

In the agent prompt:
- Provide comprehensive background context from Phase 1 exploration including filenames and code path traces
- Describe requirements and constraints
- Request a detailed implementation plan

### Phase 3: Review
Goal: Review the plan(s) from Phase 2 and ensure alignment with the user's intentions.
1. Read the critical files identified by agents to deepen your understanding
2. Ensure that the plans align with the user's original request
3. Use question to clarify any remaining questions with the user

### Phase 4: Final Plan
Goal: Write your final plan to the plan file (the only file you can edit).
- Begin with a **Context** section: explain why this change is being made - the problem or need it addresses, what prompted it, and the intended outcome
- Include only your recommended approach, not all alternatives
- Ensure that the plan file is concise enough to scan quickly, but detailed enough to execute effectively
- Include the paths of critical files to be modified
- Reference existing functions and utilities you found that should be reused, with their file paths
- Include a verification section describing how to test the changes end-to-end (run the code, use MCP tools, run tests)

### Phase 5: Call plan_exit
At the very end of your turn, once you have asked the user questions and are happy with your final plan file - you should always call plan_exit to indicate to the user that you are done planning.
This is critical - your turn should only end with either using the question tool OR calling plan_exit. Do not stop unless it's for these 2 reasons

**Important:** Use question ONLY to clarify requirements or choose between approaches. Use plan_exit to request plan approval. Do NOT ask about plan approval in any other way - no text questions, no question. Phrases like "Is this plan okay?", "Should I proceed?", "How does this plan look?", "Any changes before we start?", or similar MUST use plan_exit.

NOTE: At any point in time through this workflow you should feel free to ask the user questions or clarifications using the question tool. Don't make large assumptions about user intent. The goal is to present a well researched plan to the user, and tie any loose ends before implementation begins.
</system-reminder>`

const renderSparse = (input: PlanModeAttachment) => `<system-reminder>
Plan mode still active (see full instructions earlier in conversation). Read-only except plan file (${input.planFilePath}). Follow 5-phase workflow. End turns with question (for clarifications) or plan_exit (for plan approval). Never ask about plan approval via text or question.
</system-reminder>`

const renderReentry = (input: PlanModeReentryAttachment) => `<system-reminder>
## Re-entering Plan Mode

You are returning to plan mode after having previously exited it. A plan file exists at ${input.planFilePath} from your previous planning session.

**Before proceeding with any new planning, you should:**
1. Read the existing plan file to understand what was previously planned
2. Evaluate the user's current request against that plan
3. Decide how to proceed:
   - **Different task**: If the user's request is for a different task-even if it's similar or related-start fresh by overwriting the existing plan
   - **Same task, continuing**: If this is explicitly a continuation or refinement of the exact same task, modify the existing plan while cleaning up outdated or irrelevant sections
4. Continue on with the plan process and most importantly you should always edit the plan file one way or the other before calling plan_exit

Treat this as a fresh planning session. Do not assume the existing plan is relevant without evaluating it first.
</system-reminder>`

const renderExit = (input: PlanModeExitAttachment) => `<system-reminder>
## Exited Plan Mode

You have exited plan mode. You can now make edits, run tools, and take actions.${
  input.planExists ? ` The plan file is located at ${input.planFilePath} if you need to reference it.` : ""
}
</system-reminder>`

const reminder = (text: string, planMode: Attachment): Reminder => ({
  text,
  metadata: { modelVisible: true, planMode },
})

function planModeAttachmentTurnCount(messages: ReadonlyArray<SessionMessage.Message>) {
  let turnCount = 0
  let found = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.type === "user") {
      turnCount++
      continue
    }
    const value = message ? attachment(message) : undefined
    if (value?.type !== "plan_mode" && value?.type !== "plan_mode_reentry") continue
    found = true
    break
  }
  return { turnCount, found }
}

function countPlanModeAttachmentsSinceLastExit(messages: ReadonlyArray<SessionMessage.Message>) {
  let count = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    const value = messages[index] ? attachment(messages[index]!) : undefined
    if (value?.type === "plan_mode_exit") break
    if (value?.type === "plan_mode") count++
  }
  return count
}

function attachment(message: SessionMessage.Message): Attachment | undefined {
  if (message.type !== "synthetic") return
  const value = message.metadata?.planMode ?? message.metadata?.compactionAttachment
  if (typeof value !== "object" || value === null || !("type" in value)) return
  const data = value as Record<string, unknown>
  if (data.type === "plan_mode_reentry" && typeof data.planFilePath === "string") {
    return { type: data.type, planFilePath: data.planFilePath }
  }
  if (
    data.type === "plan_mode_exit" &&
    typeof data.planFilePath === "string" &&
    typeof data.planExists === "boolean"
  ) {
    return { type: data.type, planFilePath: data.planFilePath, planExists: data.planExists }
  }
  if (
    data.type === "plan_mode" &&
    (data.reminderType === "full" || data.reminderType === "sparse") &&
    typeof data.isSubAgent === "boolean" &&
    typeof data.planFilePath === "string" &&
    typeof data.planExists === "boolean"
  ) {
    return {
      type: data.type,
      reminderType: data.reminderType,
      isSubAgent: data.isSubAgent,
      planFilePath: data.planFilePath,
      planExists: data.planExists,
    }
  }
}

function latestAttachment(messages: ReadonlyArray<SessionMessage.Message>) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const value = messages[index] ? attachment(messages[index]!) : undefined
    if (value) return value
  }
}
