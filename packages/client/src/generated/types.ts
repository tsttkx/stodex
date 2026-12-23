import type { StodexEventEncoded } from "@stodex-ai/protocol/groups/event"

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue }

export type UnauthorizedError = { readonly _tag: "UnauthorizedError"; readonly message: string }
export const isUnauthorizedError = (value: unknown): value is UnauthorizedError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "UnauthorizedError"

export type InvalidRequestError = {
  readonly _tag: "InvalidRequestError"
  readonly message: string
  readonly kind?: string | undefined
  readonly field?: string | undefined
}
export const isInvalidRequestError = (value: unknown): value is InvalidRequestError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "InvalidRequestError"

export type ServiceUnavailableError = {
  readonly _tag: "ServiceUnavailableError"
  readonly message: string
  readonly service?: string | undefined
}
export const isServiceUnavailableError = (value: unknown): value is ServiceUnavailableError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "ServiceUnavailableError"

export type InvalidCursorError = { readonly _tag: "InvalidCursorError"; readonly message: string }
export const isInvalidCursorError = (value: unknown): value is InvalidCursorError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "InvalidCursorError"

export type SessionNotFoundError = {
  readonly _tag: "SessionNotFoundError"
  readonly sessionID: string
  readonly message: string
}
export const isSessionNotFoundError = (value: unknown): value is SessionNotFoundError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "SessionNotFoundError"

export type ConflictError = {
  readonly _tag: "ConflictError"
  readonly message: string
  readonly resource?: string | undefined
}
export const isConflictError = (value: unknown): value is ConflictError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "ConflictError"

export type MessageNotFoundError = {
  readonly _tag: "MessageNotFoundError"
  readonly sessionID: string
  readonly messageID: string
  readonly message: string
}
export const isMessageNotFoundError = (value: unknown): value is MessageNotFoundError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "MessageNotFoundError"

export type UnknownError = {
  readonly _tag: "UnknownError"
  readonly message: string
  readonly ref?: string | undefined
}
export const isUnknownError = (value: unknown): value is UnknownError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "UnknownError"

export type ProviderNotFoundError = {
  readonly _tag: "ProviderNotFoundError"
  readonly providerID: string
  readonly message: string
}
export const isProviderNotFoundError = (value: unknown): value is ProviderNotFoundError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "ProviderNotFoundError"

export type PermissionNotFoundError = {
  readonly _tag: "PermissionNotFoundError"
  readonly requestID: string
  readonly message: string
}
export const isPermissionNotFoundError = (value: unknown): value is PermissionNotFoundError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "PermissionNotFoundError"

export type PtyNotFoundError = { readonly _tag: "PtyNotFoundError"; readonly ptyID: string; readonly message: string }
export const isPtyNotFoundError = (value: unknown): value is PtyNotFoundError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "PtyNotFoundError"

export type QuestionNotFoundError = {
  readonly _tag: "QuestionNotFoundError"
  readonly requestID: string
  readonly message: string
}
export const isQuestionNotFoundError = (value: unknown): value is QuestionNotFoundError =>
  typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "QuestionNotFoundError"

export type ProjectCopyError = {
  readonly name: "ProjectCopyError"
  readonly data: { readonly message: string; readonly forceRequired?: boolean | undefined }
}
export const isProjectCopyError = (value: unknown): value is ProjectCopyError =>
  typeof value === "object" && value !== null && "name" in value && value["name"] === "ProjectCopyError"

export type HealthGetOutput = { readonly healthy: true }

export type AgentViewsListOutput = {
  readonly data: ReadonlyArray<{
    readonly sessionID: string
    readonly title: string
    readonly directory: string
    readonly sourceDirectory: string
    readonly status: "working" | "needs_input" | "idle" | "completed" | "failed" | "stopped"
    readonly pinned: boolean
    readonly connected: boolean
    readonly createdAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly updatedAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly error?: string
    readonly preview?: string
  }>
}["data"]

export type AgentViewsDispatchInput = {
  readonly sessionID?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["sessionID"]
  readonly messageID?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["messageID"]
  readonly directory: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["directory"]
  readonly prompt: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["prompt"]
  readonly title?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["title"]
  readonly agent?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["agent"]
  readonly model?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["model"]
  readonly permissionMode?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["permissionMode"]
  readonly permissions?: {
    readonly sessionID?: string
    readonly messageID?: string
    readonly directory: string
    readonly prompt: string
    readonly title?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly permissions?: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
  }["permissions"]
}

export type AgentViewsDispatchOutput = {
  readonly data: {
    readonly sessionID: string
    readonly title: string
    readonly directory: string
    readonly sourceDirectory: string
    readonly status: "working" | "needs_input" | "idle" | "completed" | "failed" | "stopped"
    readonly pinned: boolean
    readonly connected: boolean
    readonly createdAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly updatedAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly error?: string
    readonly preview?: string
  }
}["data"]

export type AgentViewsBackgroundInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type AgentViewsBackgroundOutput = {
  readonly data: {
    readonly sessionID: string
    readonly title: string
    readonly directory: string
    readonly sourceDirectory: string
    readonly status: "working" | "needs_input" | "idle" | "completed" | "failed" | "stopped"
    readonly pinned: boolean
    readonly connected: boolean
    readonly createdAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly updatedAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly error?: string
    readonly preview?: string
  }
}["data"]

export type AgentViewsForkInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly id?: {
    readonly id?: string
    readonly messageID?: string
    readonly prompt?: string
    readonly title?: string
  }["id"]
  readonly messageID?: {
    readonly id?: string
    readonly messageID?: string
    readonly prompt?: string
    readonly title?: string
  }["messageID"]
  readonly prompt?: {
    readonly id?: string
    readonly messageID?: string
    readonly prompt?: string
    readonly title?: string
  }["prompt"]
  readonly title?: {
    readonly id?: string
    readonly messageID?: string
    readonly prompt?: string
    readonly title?: string
  }["title"]
}

export type AgentViewsForkOutput = {
  readonly data: {
    readonly sessionID: string
    readonly title: string
    readonly directory: string
    readonly sourceDirectory: string
    readonly status: "working" | "needs_input" | "idle" | "completed" | "failed" | "stopped"
    readonly pinned: boolean
    readonly connected: boolean
    readonly createdAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly updatedAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly error?: string
    readonly preview?: string
  }
}["data"]

export type AgentViewsStatusInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type AgentViewsStatusOutput = {
  readonly data: {
    readonly sessionID: string
    readonly title: string
    readonly directory: string
    readonly sourceDirectory: string
    readonly status: "working" | "needs_input" | "idle" | "completed" | "failed" | "stopped"
    readonly pinned: boolean
    readonly connected: boolean
    readonly createdAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly updatedAt: number | "Infinity" | "-Infinity" | "NaN"
    readonly error?: string
    readonly preview?: string
  }
}["data"]

export type AgentViewsPeekInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type AgentViewsPeekOutput = {
  readonly data: {
    readonly info: {
      readonly sessionID: string
      readonly title: string
      readonly directory: string
      readonly sourceDirectory: string
      readonly status: "working" | "needs_input" | "idle" | "completed" | "failed" | "stopped"
      readonly pinned: boolean
      readonly connected: boolean
      readonly createdAt: number | "Infinity" | "-Infinity" | "NaN"
      readonly updatedAt: number | "Infinity" | "-Infinity" | "NaN"
      readonly error?: string
      readonly preview?: string
    }
    readonly text: string
    readonly requests?: {
      readonly questions: ReadonlyArray<{
        readonly id: string
        readonly sessionID: string
        readonly questions: ReadonlyArray<{
          readonly question: string
          readonly header: string
          readonly options: ReadonlyArray<{
            readonly label: string
            readonly description: string
            readonly preview?: string
          }>
          readonly multiple?: boolean
          readonly custom?: boolean
        }>
        readonly tool?: { readonly messageID: string; readonly callID: string }
      }>
      readonly permissions: ReadonlyArray<{
        readonly id: string
        readonly sessionID: string
        readonly action: string
        readonly resources: ReadonlyArray<string>
        readonly save?: ReadonlyArray<string>
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
      }>
    }
  }
}["data"]

export type AgentViewsRequestsInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type AgentViewsRequestsOutput = {
  readonly data: {
    readonly questions: ReadonlyArray<{
      readonly id: string
      readonly sessionID: string
      readonly questions: ReadonlyArray<{
        readonly question: string
        readonly header: string
        readonly options: ReadonlyArray<{
          readonly label: string
          readonly description: string
          readonly preview?: string
        }>
        readonly multiple?: boolean
        readonly custom?: boolean
      }>
      readonly tool?: { readonly messageID: string; readonly callID: string }
    }>
    readonly permissions: ReadonlyArray<{
      readonly id: string
      readonly sessionID: string
      readonly action: string
      readonly resources: ReadonlyArray<string>
      readonly save?: ReadonlyArray<string>
      readonly metadata?: { readonly [x: string]: JsonValue }
      readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    }>
  }
}["data"]

export type AgentViewsAnswerInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly answer: {
    readonly answer:
      | {
          readonly kind: "question"
          readonly requestID: string
          readonly answers: ReadonlyArray<ReadonlyArray<string>>
        }
      | { readonly kind: "permission"; readonly requestID: string; readonly reply: "once" | "always" | "reject" }
  }["answer"]
}

export type AgentViewsAnswerOutput = void

export type AgentViewsReplyInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly messageID: { readonly messageID: string; readonly text: string }["messageID"]
  readonly text: { readonly messageID: string; readonly text: string }["text"]
}

export type AgentViewsReplyOutput = void

export type AgentViewsStopInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type AgentViewsStopOutput = void

export type AgentViewsUpdateInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly title?: {
    readonly title?: string | undefined
    readonly pinned?: boolean | undefined
    readonly removed?: boolean | undefined
  }["title"]
  readonly pinned?: {
    readonly title?: string | undefined
    readonly pinned?: boolean | undefined
    readonly removed?: boolean | undefined
  }["pinned"]
  readonly removed?: {
    readonly title?: string | undefined
    readonly pinned?: boolean | undefined
    readonly removed?: boolean | undefined
  }["removed"]
}

export type AgentViewsUpdateOutput = void

export type LocalMessagesRootsOutput = { readonly data: ReadonlyArray<string> }["data"]

export type LocalMessagesReceiveInput = {
  readonly sender: {
    readonly sender: {
      readonly sessionID: string
      readonly agent: string
      readonly assistantMessageID: string
      readonly toolCallID: string
    }
    readonly to: string
    readonly message: string
    readonly summary?: string
    readonly targetSessionID: string
  }["sender"]
  readonly to: {
    readonly sender: {
      readonly sessionID: string
      readonly agent: string
      readonly assistantMessageID: string
      readonly toolCallID: string
    }
    readonly to: string
    readonly message: string
    readonly summary?: string
    readonly targetSessionID: string
  }["to"]
  readonly message: {
    readonly sender: {
      readonly sessionID: string
      readonly agent: string
      readonly assistantMessageID: string
      readonly toolCallID: string
    }
    readonly to: string
    readonly message: string
    readonly summary?: string
    readonly targetSessionID: string
  }["message"]
  readonly summary?: {
    readonly sender: {
      readonly sessionID: string
      readonly agent: string
      readonly assistantMessageID: string
      readonly toolCallID: string
    }
    readonly to: string
    readonly message: string
    readonly summary?: string
    readonly targetSessionID: string
  }["summary"]
  readonly targetSessionID: {
    readonly sender: {
      readonly sessionID: string
      readonly agent: string
      readonly assistantMessageID: string
      readonly toolCallID: string
    }
    readonly to: string
    readonly message: string
    readonly summary?: string
    readonly targetSessionID: string
  }["targetSessionID"]
}

export type LocalMessagesReceiveOutput = {
  readonly data: {
    readonly inputID: string
    readonly target: string
    readonly status: "delivered" | "held" | "refused"
    readonly message: string
  }
}["data"]

export type LocalMessagesWakeInput = {
  readonly sessionID: { readonly sessionID: string; readonly inputID: string }["sessionID"]
  readonly inputID: { readonly sessionID: string; readonly inputID: string }["inputID"]
}

export type LocalMessagesWakeOutput = void

export type LocationGetInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type LocationGetOutput = {
  readonly directory: string
  readonly workspaceID?: string
  readonly project: { readonly id: string; readonly directory: string }
}

export type AgentsListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type AgentsListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly modelSetting?: string
    readonly definitionSource?: {
      readonly kind: "project" | "user" | "plugin" | "inline" | "managed"
      readonly path?: string
    }
    readonly permissionMode?: "default" | "acceptEdits" | "auto" | "dontAsk" | "bypassPermissions" | "plan"
    readonly tools?: ReadonlyArray<string>
    readonly disallowedTools?: ReadonlyArray<string>
    readonly skills?: ReadonlyArray<string>
    readonly mcpServers?: ReadonlyArray<
      | string
      | {
          readonly [x: string]:
            | {
                readonly type?: "stdio"
                readonly command: string
                readonly args?: ReadonlyArray<string>
                readonly env?: { readonly [x: string]: string }
                readonly cwd?: string
              }
            | {
                readonly type: "http" | "sse" | "ws"
                readonly url: string
                readonly headers?: { readonly [x: string]: string }
                readonly headersHelper?: string
                readonly oauth?:
                  | false
                  | {
                      readonly clientId?: string
                      readonly callbackPort?: number
                      readonly authServerMetadataUrl?: string
                    }
              }
        }
    >
    readonly request: {
      readonly headers: { readonly [x: string]: string }
      readonly body: { readonly [x: string]: JsonValue }
    }
    readonly system?: string
    readonly description?: string
    readonly mode: "subagent" | "primary" | "all"
    readonly hidden: boolean
    readonly color?: string | "primary" | "secondary" | "accent" | "success" | "warning" | "error" | "info"
    readonly steps?: number
    readonly memory?: "user" | "project" | "local"
    readonly background?: boolean
    readonly isolation?: "worktree"
    readonly permissions: ReadonlyArray<{
      readonly action: string
      readonly resource: string
      readonly effect: "allow" | "deny" | "ask"
      readonly origin?: "mode" | "default"
    }>
    readonly hooks?: {
      readonly PreToolUse?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostToolUse?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostToolUseFailure?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PermissionDenied?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Notification?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly UserPromptSubmit?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SessionStart?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SessionEnd?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Stop?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly StopFailure?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SubagentStart?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SubagentStop?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PreCompact?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostCompact?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PermissionRequest?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Setup?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TeammateIdle?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TaskCreated?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TaskCompleted?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Elicitation?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly ElicitationResult?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly ConfigChange?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly WorktreeCreate?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly WorktreeRemove?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly InstructionsLoaded?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly CwdChanged?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly FileChanged?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
    }
  }>
}

export type SessionsListInput = {
  readonly workspace?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["workspace"]
  readonly limit?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["limit"]
  readonly order?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["order"]
  readonly search?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["search"]
  readonly directory?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["directory"]
  readonly project?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["project"]
  readonly subpath?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["subpath"]
  readonly cursor?: {
    readonly workspace?: string | undefined
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly search?: string | undefined
    readonly directory?: string | undefined
    readonly project?: string | undefined
    readonly subpath?: string | undefined
    readonly cursor?: string | undefined
  }["cursor"]
}

export type SessionsListOutput = {
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly parentID?: string
    readonly projectID: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly cost: number
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
    readonly time: { readonly created: number; readonly updated: number; readonly archived?: number }
    readonly title: string
    readonly location: { readonly directory: string; readonly workspaceID?: string }
    readonly subpath?: string
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly revert?: {
      readonly messageID: string
      readonly boundary?: "before" | "after"
      readonly revision?: string
      readonly messageIDs?: ReadonlyArray<string>
      readonly partIDs?: ReadonlyArray<string>
      readonly restoreFiles?: boolean
      readonly restorePaths?: ReadonlyArray<string>
      readonly partID?: string
      readonly snapshot?: string
      readonly diff?: string
      readonly files?: ReadonlyArray<{
        readonly path: string
        readonly status: "added" | "modified" | "deleted"
        readonly additions: number
        readonly deletions: number
        readonly patch: string
      }>
    }
  }>
  readonly cursor: { readonly previous?: string | null; readonly next?: string | null }
}

export type SessionsCreateInput = {
  readonly id?: {
    readonly id?: string | null
    readonly agent?: string | null
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string } | null
    readonly location?: { readonly directory: string; readonly workspaceID?: string } | null
  }["id"]
  readonly agent?: {
    readonly id?: string | null
    readonly agent?: string | null
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string } | null
    readonly location?: { readonly directory: string; readonly workspaceID?: string } | null
  }["agent"]
  readonly model?: {
    readonly id?: string | null
    readonly agent?: string | null
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string } | null
    readonly location?: { readonly directory: string; readonly workspaceID?: string } | null
  }["model"]
  readonly location?: {
    readonly id?: string | null
    readonly agent?: string | null
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string } | null
    readonly location?: { readonly directory: string; readonly workspaceID?: string } | null
  }["location"]
}

export type SessionsCreateOutput = {
  readonly data: {
    readonly id: string
    readonly parentID?: string
    readonly projectID: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly cost: number
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
    readonly time: { readonly created: number; readonly updated: number; readonly archived?: number }
    readonly title: string
    readonly location: { readonly directory: string; readonly workspaceID?: string }
    readonly subpath?: string
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly revert?: {
      readonly messageID: string
      readonly boundary?: "before" | "after"
      readonly revision?: string
      readonly messageIDs?: ReadonlyArray<string>
      readonly partIDs?: ReadonlyArray<string>
      readonly restoreFiles?: boolean
      readonly restorePaths?: ReadonlyArray<string>
      readonly partID?: string
      readonly snapshot?: string
      readonly diff?: string
      readonly files?: ReadonlyArray<{
        readonly path: string
        readonly status: "added" | "modified" | "deleted"
        readonly additions: number
        readonly deletions: number
        readonly patch: string
      }>
    }
  }
}["data"]

export type SessionsActiveOutput = { readonly data: { readonly [x: string]: { readonly type: "running" } } }["data"]

export type SessionsGetInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsGetOutput = {
  readonly data: {
    readonly id: string
    readonly parentID?: string
    readonly projectID: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly cost: number
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
    readonly time: { readonly created: number; readonly updated: number; readonly archived?: number }
    readonly title: string
    readonly location: { readonly directory: string; readonly workspaceID?: string }
    readonly subpath?: string
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly revert?: {
      readonly messageID: string
      readonly boundary?: "before" | "after"
      readonly revision?: string
      readonly messageIDs?: ReadonlyArray<string>
      readonly partIDs?: ReadonlyArray<string>
      readonly restoreFiles?: boolean
      readonly restorePaths?: ReadonlyArray<string>
      readonly partID?: string
      readonly snapshot?: string
      readonly diff?: string
      readonly files?: ReadonlyArray<{
        readonly path: string
        readonly status: "added" | "modified" | "deleted"
        readonly additions: number
        readonly deletions: number
        readonly patch: string
      }>
    }
  }
}["data"]

export type SessionsAgentTasksInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsAgentTasksOutput = {
  readonly data: ReadonlyArray<{
    readonly taskID: string
    readonly childID: string
    readonly parentID: string
    readonly name: string
    readonly description: string
    readonly agent: string
    readonly state: "preparing" | "running" | "closing" | "settled"
    readonly active?: boolean
    readonly background?: boolean
    readonly contextMode?: "fresh" | "fork"
    readonly timeCreated: number
    readonly timeUpdated: number
    readonly outcome?: {
      readonly status: "completed" | "failed" | "cancelled"
      readonly reason: string
      readonly resultMessageID?: string
      readonly cancellationSource?: "agent" | "user"
      readonly durationMs?: number
    }
  }>
}["data"]

export type SessionsCompactionStatusInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsCompactionStatusOutput = {
  readonly data: {
    readonly state: "running" | "unconfirmed"
    readonly messageID: string
    readonly startedAt: number
    readonly responseLength: number
  } | null
}["data"]

export type SessionsSwitchAgentInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly agent: { readonly agent: string }["agent"]
}

export type SessionsSwitchAgentOutput = void

export type SessionsSwitchModelInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly model: {
    readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
  }["model"]
}

export type SessionsSwitchModelOutput = void

export type SessionsPromptInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly id?: {
    readonly id?: string | null
    readonly prompt: {
      readonly text: string
      readonly subtask?: {
        readonly agent: string
        readonly description: string
        readonly prompt: string
        readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly command?: string
      }
      readonly files?: ReadonlyArray<{
        readonly uri: string
        readonly name?: string
        readonly description?: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly agents?: ReadonlyArray<{
        readonly name: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly additionalDirectories?: ReadonlyArray<string>
      readonly additionalDirectoryInstructions?: boolean
      readonly format?:
        | { readonly type: "text" }
        | {
            readonly type: "json_schema"
            readonly schema: { readonly [x: string]: JsonValue }
            readonly retryCount?: number
          }
      readonly system?: string
      readonly tools?: { readonly [x: string]: boolean }
      readonly execution?: {
        readonly interactive?: boolean
        readonly maxTurns?: number
        readonly maxBudgetUsd?: number
        readonly taskBudget?: number
        readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly thinking?:
          | { readonly type: "adaptive" }
          | { readonly type: "disabled" }
          | { readonly type: "enabled"; readonly budgetTokens: number }
        readonly effort?: "low" | "medium" | "high" | "max"
      }
    }
    readonly delivery?: "steer" | "queue" | null
    readonly resume?: boolean | null
  }["id"]
  readonly prompt: {
    readonly id?: string | null
    readonly prompt: {
      readonly text: string
      readonly subtask?: {
        readonly agent: string
        readonly description: string
        readonly prompt: string
        readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly command?: string
      }
      readonly files?: ReadonlyArray<{
        readonly uri: string
        readonly name?: string
        readonly description?: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly agents?: ReadonlyArray<{
        readonly name: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly additionalDirectories?: ReadonlyArray<string>
      readonly additionalDirectoryInstructions?: boolean
      readonly format?:
        | { readonly type: "text" }
        | {
            readonly type: "json_schema"
            readonly schema: { readonly [x: string]: JsonValue }
            readonly retryCount?: number
          }
      readonly system?: string
      readonly tools?: { readonly [x: string]: boolean }
      readonly execution?: {
        readonly interactive?: boolean
        readonly maxTurns?: number
        readonly maxBudgetUsd?: number
        readonly taskBudget?: number
        readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly thinking?:
          | { readonly type: "adaptive" }
          | { readonly type: "disabled" }
          | { readonly type: "enabled"; readonly budgetTokens: number }
        readonly effort?: "low" | "medium" | "high" | "max"
      }
    }
    readonly delivery?: "steer" | "queue" | null
    readonly resume?: boolean | null
  }["prompt"]
  readonly delivery?: {
    readonly id?: string | null
    readonly prompt: {
      readonly text: string
      readonly subtask?: {
        readonly agent: string
        readonly description: string
        readonly prompt: string
        readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly command?: string
      }
      readonly files?: ReadonlyArray<{
        readonly uri: string
        readonly name?: string
        readonly description?: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly agents?: ReadonlyArray<{
        readonly name: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly additionalDirectories?: ReadonlyArray<string>
      readonly additionalDirectoryInstructions?: boolean
      readonly format?:
        | { readonly type: "text" }
        | {
            readonly type: "json_schema"
            readonly schema: { readonly [x: string]: JsonValue }
            readonly retryCount?: number
          }
      readonly system?: string
      readonly tools?: { readonly [x: string]: boolean }
      readonly execution?: {
        readonly interactive?: boolean
        readonly maxTurns?: number
        readonly maxBudgetUsd?: number
        readonly taskBudget?: number
        readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly thinking?:
          | { readonly type: "adaptive" }
          | { readonly type: "disabled" }
          | { readonly type: "enabled"; readonly budgetTokens: number }
        readonly effort?: "low" | "medium" | "high" | "max"
      }
    }
    readonly delivery?: "steer" | "queue" | null
    readonly resume?: boolean | null
  }["delivery"]
  readonly resume?: {
    readonly id?: string | null
    readonly prompt: {
      readonly text: string
      readonly subtask?: {
        readonly agent: string
        readonly description: string
        readonly prompt: string
        readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly command?: string
      }
      readonly files?: ReadonlyArray<{
        readonly uri: string
        readonly name?: string
        readonly description?: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly agents?: ReadonlyArray<{
        readonly name: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly additionalDirectories?: ReadonlyArray<string>
      readonly additionalDirectoryInstructions?: boolean
      readonly format?:
        | { readonly type: "text" }
        | {
            readonly type: "json_schema"
            readonly schema: { readonly [x: string]: JsonValue }
            readonly retryCount?: number
          }
      readonly system?: string
      readonly tools?: { readonly [x: string]: boolean }
      readonly execution?: {
        readonly interactive?: boolean
        readonly maxTurns?: number
        readonly maxBudgetUsd?: number
        readonly taskBudget?: number
        readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly thinking?:
          | { readonly type: "adaptive" }
          | { readonly type: "disabled" }
          | { readonly type: "enabled"; readonly budgetTokens: number }
        readonly effort?: "low" | "medium" | "high" | "max"
      }
    }
    readonly delivery?: "steer" | "queue" | null
    readonly resume?: boolean | null
  }["resume"]
}

export type SessionsPromptOutput = {
  readonly data: {
    readonly admittedSeq: number
    readonly id: string
    readonly sessionID: string
    readonly prompt: {
      readonly text: string
      readonly subtask?: {
        readonly agent: string
        readonly description: string
        readonly prompt: string
        readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly command?: string
      }
      readonly files?: ReadonlyArray<{
        readonly uri: string
        readonly mime: string
        readonly origin?: "file" | "at-mention" | "mcp-resource"
        readonly name?: string
        readonly description?: string
        readonly blocks?: ReadonlyArray<string>
        readonly pageCount?: number
        readonly fileSize?: number
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly agents?: ReadonlyArray<{
        readonly name: string
        readonly source?: { readonly start: number; readonly end: number; readonly text: string }
      }>
      readonly additionalDirectories?: ReadonlyArray<string>
      readonly additionalDirectoryInstructions?: boolean
      readonly format?:
        | { readonly type: "text" }
        | {
            readonly type: "json_schema"
            readonly schema: { readonly [x: string]: JsonValue }
            readonly retryCount?: number
          }
      readonly system?: string
      readonly tools?: { readonly [x: string]: boolean }
      readonly execution?: {
        readonly interactive?: boolean
        readonly maxTurns?: number
        readonly maxBudgetUsd?: number
        readonly taskBudget?: number
        readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly thinking?:
          | { readonly type: "adaptive" }
          | { readonly type: "disabled" }
          | { readonly type: "enabled"; readonly budgetTokens: number }
        readonly effort?: "low" | "medium" | "high" | "max"
      }
    }
    readonly delivery: "steer" | "queue"
    readonly timeCreated: number
    readonly promotedSeq?: number
    readonly agentTaskID?: string
    readonly cancelledSeq?: number
    readonly held?: boolean
  }
}["data"]

export type SessionsActivateInputInput = {
  readonly sessionID: { readonly sessionID: string; readonly inputID: string }["sessionID"]
  readonly inputID: { readonly sessionID: string; readonly inputID: string }["inputID"]
}

export type SessionsActivateInputOutput = void

export type SessionsCompactInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly requestID?: {
    readonly requestID?: string | undefined
    readonly customInstructions?: string | undefined
  }["requestID"]
  readonly customInstructions?: {
    readonly requestID?: string | undefined
    readonly customInstructions?: string | undefined
  }["customInstructions"]
}

export type SessionsCompactOutput = void

export type SessionsResumeInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsResumeOutput = void

export type SessionsEnterWorktreeInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly name?: { readonly name?: string | undefined; readonly path?: string | undefined }["name"]
  readonly path?: { readonly name?: string | undefined; readonly path?: string | undefined }["path"]
}

export type SessionsEnterWorktreeOutput = {
  readonly data: {
    readonly directory: string
    readonly worktree: string
    readonly retained: boolean
    readonly message: string
  }
}["data"]

export type SessionsExitWorktreeInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly keep?: { readonly keep?: boolean | undefined }["keep"]
}

export type SessionsExitWorktreeOutput = {
  readonly data: {
    readonly directory: string
    readonly worktree: string
    readonly retained: boolean
    readonly message: string
  }
}["data"]

export type SessionsOpenRuntimeInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsOpenRuntimeOutput = { readonly data: boolean }["data"]

export type SessionsCloseRuntimeInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly force?: { readonly force?: "true" | undefined; readonly ifIdle?: "true" | undefined }["force"]
  readonly ifIdle?: { readonly force?: "true" | undefined; readonly ifIdle?: "true" | undefined }["ifIdle"]
}

export type SessionsCloseRuntimeOutput = { readonly data: boolean }["data"]

export type SessionsWaitInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsWaitOutput = void

export type SessionsStageInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly messageID: {
    readonly messageID: string
    readonly boundary?: "before" | "after" | undefined
    readonly partID?: string | undefined
    readonly files?: boolean | undefined
  }["messageID"]
  readonly boundary?: {
    readonly messageID: string
    readonly boundary?: "before" | "after" | undefined
    readonly partID?: string | undefined
    readonly files?: boolean | undefined
  }["boundary"]
  readonly partID?: {
    readonly messageID: string
    readonly boundary?: "before" | "after" | undefined
    readonly partID?: string | undefined
    readonly files?: boolean | undefined
  }["partID"]
  readonly files?: {
    readonly messageID: string
    readonly boundary?: "before" | "after" | undefined
    readonly partID?: string | undefined
    readonly files?: boolean | undefined
  }["files"]
}

export type SessionsStageOutput = {
  readonly data: {
    readonly messageID: string
    readonly boundary?: "before" | "after"
    readonly revision?: string
    readonly messageIDs?: ReadonlyArray<string>
    readonly partIDs?: ReadonlyArray<string>
    readonly restoreFiles?: boolean
    readonly restorePaths?: ReadonlyArray<string>
    readonly partID?: string
    readonly snapshot?: string
    readonly diff?: string
    readonly files?: ReadonlyArray<{
      readonly path: string
      readonly status: "added" | "modified" | "deleted"
      readonly additions: number
      readonly deletions: number
      readonly patch: string
    }>
  }
}["data"]

export type SessionsClearInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsClearOutput = void

export type SessionsCommitInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsCommitOutput = void

export type SessionsContextInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsContextOutput = {
  readonly data: ReadonlyArray<
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "agent-switched"
        readonly agent: string
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "model-switched"
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly text: string
        readonly subtask?: {
          readonly agent: string
          readonly description: string
          readonly prompt: string
          readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly command?: string
        }
        readonly files?: ReadonlyArray<{
          readonly uri: string
          readonly mime: string
          readonly origin?: "file" | "at-mention" | "mcp-resource"
          readonly name?: string
          readonly description?: string
          readonly blocks?: ReadonlyArray<string>
          readonly pageCount?: number
          readonly fileSize?: number
          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
        }>
        readonly agents?: ReadonlyArray<{
          readonly name: string
          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
        }>
        readonly additionalDirectories?: ReadonlyArray<string>
        readonly additionalDirectoryInstructions?: boolean
        readonly format?:
          | { readonly type: "text" }
          | {
              readonly type: "json_schema"
              readonly schema: { readonly [x: string]: JsonValue }
              readonly retryCount?: number
            }
        readonly system?: string
        readonly tools?: { readonly [x: string]: boolean }
        readonly execution?: {
          readonly interactive?: boolean
          readonly maxTurns?: number
          readonly maxBudgetUsd?: number
          readonly taskBudget?: number
          readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly thinking?:
            | { readonly type: "adaptive" }
            | { readonly type: "disabled" }
            | { readonly type: "enabled"; readonly budgetTokens: number }
          readonly effort?: "low" | "medium" | "high" | "max"
        }
        readonly type: "user"
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly sessionID: string
        readonly text: string
        readonly type: "synthetic"
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "system"
        readonly text: string
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number; readonly completed?: number }
        readonly type: "shell"
        readonly callID: string
        readonly command: string
        readonly output: string
        readonly stderr?: string
        readonly exitCode?: number | "Infinity" | "-Infinity" | "NaN"
        readonly interrupted?: boolean
        readonly persisted?: boolean
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number; readonly completed?: number }
        readonly type: "assistant"
        readonly agent: string
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly content: ReadonlyArray<
          | {
              readonly type: "text"
              readonly id: string
              readonly text: string
              readonly phase?: "commentary" | "final_answer"
            }
          | {
              readonly type: "reasoning"
              readonly id: string
              readonly text: string
              readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
              readonly time?: { readonly created: number; readonly completed?: number }
            }
          | {
              readonly type: "tool"
              readonly id: string
              readonly name: string
              readonly provider?: {
                readonly executed: boolean
                readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                readonly resultMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
              }
              readonly state:
                | { readonly status: "pending"; readonly input: string }
                | {
                    readonly status: "running"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                  }
                | {
                    readonly status: "completed"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly attachments?: ReadonlyArray<{
                      readonly uri: string
                      readonly mime: string
                      readonly origin?: "file" | "at-mention" | "mcp-resource"
                      readonly name?: string
                      readonly description?: string
                      readonly blocks?: ReadonlyArray<string>
                      readonly pageCount?: number
                      readonly fileSize?: number
                      readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                    }>
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                    readonly outputPaths?: ReadonlyArray<string>
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly result?: JsonValue
                  }
                | {
                    readonly status: "error"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly error: { readonly type: "unknown"; readonly message: string }
                    readonly result?: JsonValue
                  }
              readonly time: {
                readonly created: number
                readonly ran?: number
                readonly completed?: number
                readonly pruned?: number
              }
            }
        >
        readonly snapshot?: { readonly start?: string; readonly end?: string; readonly files?: ReadonlyArray<string> }
        readonly finish?: string
        readonly cost?: number
        readonly usageKnown?: boolean
        readonly inputBasis?: {
          readonly prefixLength: number
          readonly prefixHash: string
          readonly variableTokens: number
        }
        readonly costKnown?: boolean
        readonly tokens?: {
          readonly input: number
          readonly output: number
          readonly reasoning: number
          readonly cache: { readonly read: number; readonly write: number }
        }
        readonly structured?: JsonValue
        readonly error?:
          | { readonly type: "unknown"; readonly message: string }
          | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
      }
    | {
        readonly type: "compaction"
        readonly reason: "auto" | "manual"
        readonly summary: string
        readonly recent: string
        readonly tokenEstimate?: {
          readonly before: number
          readonly after: number
          readonly decision?: {
            readonly trigger: "threshold" | "overflow"
            readonly source: "estimated" | "usage-delta" | "provider-count"
            readonly threshold: number
            readonly projectedInput: number
            readonly previousInput?: number
          }
        }
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
      }
  >
}["data"]

export type SessionsBackgroundTasksInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsBackgroundTasksOutput = { readonly data: ReadonlyArray<string> }["data"]

export type SessionsShellsInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsShellsOutput = {
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly sessionID: string
    readonly command: string
    readonly description: string
    readonly kind: "bash" | "monitor"
    readonly status: "running" | "completed" | "failed" | "killed"
    readonly startTime: number
    readonly endTime?: number
    readonly exitCode?: number
  }>
}["data"]

export type SessionsShellOutputInput = {
  readonly sessionID: { readonly sessionID: string; readonly taskID: string }["sessionID"]
  readonly taskID: { readonly sessionID: string; readonly taskID: string }["taskID"]
}

export type SessionsShellOutputOutput = { readonly content: string; readonly bytesTotal: number }

export type SessionsStopShellInput = {
  readonly sessionID: { readonly sessionID: string; readonly taskID: string }["sessionID"]
  readonly taskID: { readonly sessionID: string; readonly taskID: string }["taskID"]
}

export type SessionsStopShellOutput = {
  readonly data: {
    readonly id: string
    readonly sessionID: string
    readonly command: string
    readonly description: string
    readonly kind: "bash" | "monitor"
    readonly status: "running" | "completed" | "failed" | "killed"
    readonly startTime: number
    readonly endTime?: number
    readonly exitCode?: number
  }
}["data"]

export type SessionsTasksInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsTasksOutput = {
  readonly listID: string
  readonly tasks: ReadonlyArray<{
    readonly id: string
    readonly subject: string
    readonly description: string
    readonly activeForm?: string
    readonly owner?: string
    readonly status: "pending" | "in_progress" | "completed"
    readonly blocks: ReadonlyArray<string>
    readonly blockedBy: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
  }>
}

export type SessionsClearCompletedTasksInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly listID: { readonly listID: string }["listID"]
}

export type SessionsClearCompletedTasksOutput = boolean

export type SessionsContextRequestInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type SessionsContextRequestOutput = {
  readonly data: {
    readonly model: {
      readonly providerID: string
      readonly modelID: string
      readonly context: number
      readonly output: number
      readonly input?: number
      readonly autoCompactTokens?: number
    }
    readonly system: ReadonlyArray<string>
    readonly messages: ReadonlyArray<{
      readonly role: "user" | "assistant" | "system" | "tool"
      readonly content: ReadonlyArray<
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "reasoning"; readonly text: string }
        | {
            readonly type: "media"
            readonly mediaType: string
            readonly dataLength: number
            readonly filename?: string
          }
        | { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly input: JsonValue }
        | {
            readonly type: "tool-result"
            readonly id: string
            readonly name: string
            readonly resultType: "json" | "text" | "error" | "content"
            readonly result: JsonValue
          }
      >
    }>
    readonly tools: ReadonlyArray<{
      readonly name: string
      readonly description: string
      readonly inputSchema: JsonValue
      readonly outputSchema?: JsonValue
      readonly deferLoading?: boolean
      readonly isMcp?: boolean
    }>
    readonly availableTools: ReadonlyArray<{
      readonly name: string
      readonly description: string
      readonly inputSchema: JsonValue
      readonly outputSchema?: JsonValue
      readonly deferLoading?: boolean
      readonly isMcp?: boolean
    }>
  } | null
}["data"]

export type SessionsHistoryInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly limit?: {
    readonly limit?: number | undefined
    readonly after?: number | undefined
    readonly inputIDs?: ReadonlyArray<string> | undefined
  }["limit"]
  readonly after?: {
    readonly limit?: number | undefined
    readonly after?: number | undefined
    readonly inputIDs?: ReadonlyArray<string> | undefined
  }["after"]
  readonly inputIDs?: {
    readonly limit?: number | undefined
    readonly after?: number | undefined
    readonly inputIDs?: ReadonlyArray<string> | undefined
  }["inputIDs"]
}

export type SessionsHistoryOutput = {
  readonly data: ReadonlyArray<
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.revert.prepared"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly preparation: { readonly snapshot?: string; readonly paths: ReadonlyArray<string> }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.revert.recovered"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: { readonly timestamp: number; readonly sessionID: string }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.agent.switched"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly agent: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.model.switched"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.message.removed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: { readonly timestamp: number; readonly sessionID: string; readonly messageID: string }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.message.copied"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly message:
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number }
                readonly type: "agent-switched"
                readonly agent: string
              }
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number }
                readonly type: "model-switched"
                readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
              }
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number }
                readonly text: string
                readonly subtask?: {
                  readonly agent: string
                  readonly description: string
                  readonly prompt: string
                  readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                  readonly command?: string
                }
                readonly files?: ReadonlyArray<{
                  readonly uri: string
                  readonly mime: string
                  readonly origin?: "file" | "at-mention" | "mcp-resource"
                  readonly name?: string
                  readonly description?: string
                  readonly blocks?: ReadonlyArray<string>
                  readonly pageCount?: number
                  readonly fileSize?: number
                  readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                }>
                readonly agents?: ReadonlyArray<{
                  readonly name: string
                  readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                }>
                readonly additionalDirectories?: ReadonlyArray<string>
                readonly additionalDirectoryInstructions?: boolean
                readonly format?:
                  | { readonly type: "text" }
                  | {
                      readonly type: "json_schema"
                      readonly schema: { readonly [x: string]: JsonValue }
                      readonly retryCount?: number
                    }
                readonly system?: string
                readonly tools?: { readonly [x: string]: boolean }
                readonly execution?: {
                  readonly interactive?: boolean
                  readonly maxTurns?: number
                  readonly maxBudgetUsd?: number
                  readonly taskBudget?: number
                  readonly fallbackModel?: {
                    readonly id: string
                    readonly providerID: string
                    readonly variant?: string
                  }
                  readonly thinking?:
                    | { readonly type: "adaptive" }
                    | { readonly type: "disabled" }
                    | { readonly type: "enabled"; readonly budgetTokens: number }
                  readonly effort?: "low" | "medium" | "high" | "max"
                }
                readonly type: "user"
              }
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number }
                readonly sessionID: string
                readonly text: string
                readonly type: "synthetic"
              }
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number }
                readonly type: "system"
                readonly text: string
              }
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number; readonly completed?: number }
                readonly type: "shell"
                readonly callID: string
                readonly command: string
                readonly output: string
                readonly stderr?: string
                readonly exitCode?: number | "Infinity" | "-Infinity" | "NaN"
                readonly interrupted?: boolean
                readonly persisted?: boolean
              }
            | {
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number; readonly completed?: number }
                readonly type: "assistant"
                readonly agent: string
                readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly content: ReadonlyArray<
                  | {
                      readonly type: "text"
                      readonly id: string
                      readonly text: string
                      readonly phase?: "commentary" | "final_answer"
                    }
                  | {
                      readonly type: "reasoning"
                      readonly id: string
                      readonly text: string
                      readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                      readonly time?: { readonly created: number; readonly completed?: number }
                    }
                  | {
                      readonly type: "tool"
                      readonly id: string
                      readonly name: string
                      readonly provider?: {
                        readonly executed: boolean
                        readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                        readonly resultMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                      }
                      readonly state:
                        | { readonly status: "pending"; readonly input: string }
                        | {
                            readonly status: "running"
                            readonly input: { readonly [x: string]: JsonValue }
                            readonly structured: { readonly [x: string]: JsonValue }
                            readonly content: ReadonlyArray<
                              | { readonly type: "text"; readonly text: string }
                              | {
                                  readonly type: "file"
                                  readonly uri: string
                                  readonly mime: string
                                  readonly name?: string
                                }
                              | { readonly type: "tool-reference"; readonly name: string }
                            >
                          }
                        | {
                            readonly status: "completed"
                            readonly input: { readonly [x: string]: JsonValue }
                            readonly attachments?: ReadonlyArray<{
                              readonly uri: string
                              readonly mime: string
                              readonly origin?: "file" | "at-mention" | "mcp-resource"
                              readonly name?: string
                              readonly description?: string
                              readonly blocks?: ReadonlyArray<string>
                              readonly pageCount?: number
                              readonly fileSize?: number
                              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                            }>
                            readonly content: ReadonlyArray<
                              | { readonly type: "text"; readonly text: string }
                              | {
                                  readonly type: "file"
                                  readonly uri: string
                                  readonly mime: string
                                  readonly name?: string
                                }
                              | { readonly type: "tool-reference"; readonly name: string }
                            >
                            readonly outputPaths?: ReadonlyArray<string>
                            readonly structured: { readonly [x: string]: JsonValue }
                            readonly result?: JsonValue
                          }
                        | {
                            readonly status: "error"
                            readonly input: { readonly [x: string]: JsonValue }
                            readonly content: ReadonlyArray<
                              | { readonly type: "text"; readonly text: string }
                              | {
                                  readonly type: "file"
                                  readonly uri: string
                                  readonly mime: string
                                  readonly name?: string
                                }
                              | { readonly type: "tool-reference"; readonly name: string }
                            >
                            readonly structured: { readonly [x: string]: JsonValue }
                            readonly error: { readonly type: "unknown"; readonly message: string }
                            readonly result?: JsonValue
                          }
                      readonly time: {
                        readonly created: number
                        readonly ran?: number
                        readonly completed?: number
                        readonly pruned?: number
                      }
                    }
                >
                readonly snapshot?: {
                  readonly start?: string
                  readonly end?: string
                  readonly files?: ReadonlyArray<string>
                }
                readonly finish?: string
                readonly cost?: number
                readonly usageKnown?: boolean
                readonly inputBasis?: {
                  readonly prefixLength: number
                  readonly prefixHash: string
                  readonly variableTokens: number
                }
                readonly costKnown?: boolean
                readonly tokens?: {
                  readonly input: number
                  readonly output: number
                  readonly reasoning: number
                  readonly cache: { readonly read: number; readonly write: number }
                }
                readonly structured?: JsonValue
                readonly error?:
                  | { readonly type: "unknown"; readonly message: string }
                  | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
              }
            | {
                readonly type: "compaction"
                readonly reason: "auto" | "manual"
                readonly summary: string
                readonly recent: string
                readonly tokenEstimate?: {
                  readonly before: number
                  readonly after: number
                  readonly decision?: {
                    readonly trigger: "threshold" | "overflow"
                    readonly source: "estimated" | "usage-delta" | "provider-count"
                    readonly threshold: number
                    readonly projectedInput: number
                    readonly previousInput?: number
                  }
                }
                readonly id: string
                readonly metadata?: { readonly [x: string]: JsonValue }
                readonly time: { readonly created: number }
              }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.moved"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly location: { readonly directory: string; readonly workspaceID?: string }
          readonly subdirectory?: string
          readonly metadata?: { readonly [x: string]: JsonValue } | null
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.title.updated"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly previousTitle: string
          readonly title: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.prompted"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly prompt: {
            readonly text: string
            readonly subtask?: {
              readonly agent: string
              readonly description: string
              readonly prompt: string
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly command?: string
            }
            readonly files?: ReadonlyArray<{
              readonly uri: string
              readonly mime: string
              readonly origin?: "file" | "at-mention" | "mcp-resource"
              readonly name?: string
              readonly description?: string
              readonly blocks?: ReadonlyArray<string>
              readonly pageCount?: number
              readonly fileSize?: number
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly agents?: ReadonlyArray<{
              readonly name: string
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly additionalDirectories?: ReadonlyArray<string>
            readonly additionalDirectoryInstructions?: boolean
            readonly format?:
              | { readonly type: "text" }
              | {
                  readonly type: "json_schema"
                  readonly schema: { readonly [x: string]: JsonValue }
                  readonly retryCount?: number
                }
            readonly system?: string
            readonly tools?: { readonly [x: string]: boolean }
            readonly execution?: {
              readonly interactive?: boolean
              readonly maxTurns?: number
              readonly maxBudgetUsd?: number
              readonly taskBudget?: number
              readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly thinking?:
                | { readonly type: "adaptive" }
                | { readonly type: "disabled" }
                | { readonly type: "enabled"; readonly budgetTokens: number }
              readonly effort?: "low" | "medium" | "high" | "max"
            }
          }
          readonly delivery: "steer" | "queue"
          readonly revertRevision?: string
          readonly metadata?: { readonly [x: string]: JsonValue }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.prompt.admitted"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly prompt: {
            readonly text: string
            readonly subtask?: {
              readonly agent: string
              readonly description: string
              readonly prompt: string
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly command?: string
            }
            readonly files?: ReadonlyArray<{
              readonly uri: string
              readonly mime: string
              readonly origin?: "file" | "at-mention" | "mcp-resource"
              readonly name?: string
              readonly description?: string
              readonly blocks?: ReadonlyArray<string>
              readonly pageCount?: number
              readonly fileSize?: number
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly agents?: ReadonlyArray<{
              readonly name: string
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly additionalDirectories?: ReadonlyArray<string>
            readonly additionalDirectoryInstructions?: boolean
            readonly format?:
              | { readonly type: "text" }
              | {
                  readonly type: "json_schema"
                  readonly schema: { readonly [x: string]: JsonValue }
                  readonly retryCount?: number
                }
            readonly system?: string
            readonly tools?: { readonly [x: string]: boolean }
            readonly execution?: {
              readonly interactive?: boolean
              readonly maxTurns?: number
              readonly maxBudgetUsd?: number
              readonly taskBudget?: number
              readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly thinking?:
                | { readonly type: "adaptive" }
                | { readonly type: "disabled" }
                | { readonly type: "enabled"; readonly budgetTokens: number }
              readonly effort?: "low" | "medium" | "high" | "max"
            }
          }
          readonly delivery: "steer" | "queue"
          readonly revertRevision?: string
          readonly metadata?: { readonly [x: string]: JsonValue }
          readonly agentTask?: {
            readonly inputID: string
            readonly taskID: string
            readonly childID: string
            readonly source: {
              readonly parentSessionID: string
              readonly senderSessionID?: string
              readonly assistantMessageID: string
              readonly toolCallID: string
            }
            readonly prompt: {
              readonly text: string
              readonly subtask?: {
                readonly agent: string
                readonly description: string
                readonly prompt: string
                readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly command?: string
              }
              readonly files?: ReadonlyArray<{
                readonly uri: string
                readonly mime: string
                readonly origin?: "file" | "at-mention" | "mcp-resource"
                readonly name?: string
                readonly description?: string
                readonly blocks?: ReadonlyArray<string>
                readonly pageCount?: number
                readonly fileSize?: number
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly agents?: ReadonlyArray<{
                readonly name: string
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly additionalDirectories?: ReadonlyArray<string>
              readonly additionalDirectoryInstructions?: boolean
              readonly format?:
                | { readonly type: "text" }
                | {
                    readonly type: "json_schema"
                    readonly schema: { readonly [x: string]: JsonValue }
                    readonly retryCount?: number
                  }
              readonly system?: string
              readonly tools?: { readonly [x: string]: boolean }
              readonly execution?: {
                readonly interactive?: boolean
                readonly maxTurns?: number
                readonly maxBudgetUsd?: number
                readonly taskBudget?: number
                readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly thinking?:
                  | { readonly type: "adaptive" }
                  | { readonly type: "disabled" }
                  | { readonly type: "enabled"; readonly budgetTokens: number }
                readonly effort?: "low" | "medium" | "high" | "max"
              }
            }
            readonly delivery: "steer" | "queue"
          }
          readonly interactive?: boolean
          readonly held?: boolean
          readonly continueRevert?: boolean
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.prompt.decided"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly decision: "release" | "cancel"
          readonly reason?: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.agent-task.reserved"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly task: {
            readonly taskID: string
            readonly childID: string
            readonly source: {
              readonly parentSessionID: string
              readonly senderSessionID?: string
              readonly assistantMessageID: string
              readonly toolCallID: string
            }
            readonly inputID: string
            readonly authorization: string
            readonly name: string
            readonly description: string
            readonly agent: string
            readonly parentAgent?: string
            readonly reportTo?: { readonly sessionID: string; readonly taskID?: string }
            readonly query: {
              readonly interactive?: boolean
              readonly background?: boolean
              readonly name?: string
              readonly contextMode?: "fresh" | "fork"
              readonly isolation?: "worktree"
              readonly maxTurns?: number
              readonly maxOutputTokens?: number
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
            }
            readonly state: "preparing" | "running" | "closing" | "settled"
            readonly outcome?: {
              readonly status: "completed" | "failed" | "cancelled"
              readonly cancellationSource?: "agent" | "user"
              readonly reason: string
              readonly resultMessageID?: string
              readonly text?: string
              readonly worktree?: {
                readonly directory: string
                readonly retained: boolean
                readonly backgroundTaskIDs?: ReadonlyArray<string>
              }
              readonly inputIDs?: ReadonlyArray<string>
              readonly usage?: {
                readonly inputTokens: number
                readonly outputTokens: number
                readonly reasoningTokens: number
                readonly cacheReadTokens: number
                readonly cacheWriteTokens: number
                readonly toolUses: number
                readonly durationMs: number
              }
            }
            readonly deliveryError?: string
            readonly notification?: {
              readonly id: string
              readonly parentSessionID: string
              readonly prompt: {
                readonly text: string
                readonly subtask?: {
                  readonly agent: string
                  readonly description: string
                  readonly prompt: string
                  readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                  readonly command?: string
                }
                readonly files?: ReadonlyArray<{
                  readonly uri: string
                  readonly mime: string
                  readonly origin?: "file" | "at-mention" | "mcp-resource"
                  readonly name?: string
                  readonly description?: string
                  readonly blocks?: ReadonlyArray<string>
                  readonly pageCount?: number
                  readonly fileSize?: number
                  readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                }>
                readonly agents?: ReadonlyArray<{
                  readonly name: string
                  readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                }>
                readonly additionalDirectories?: ReadonlyArray<string>
                readonly additionalDirectoryInstructions?: boolean
                readonly format?:
                  | { readonly type: "text" }
                  | {
                      readonly type: "json_schema"
                      readonly schema: { readonly [x: string]: JsonValue }
                      readonly retryCount?: number
                    }
                readonly system?: string
                readonly tools?: { readonly [x: string]: boolean }
                readonly execution?: {
                  readonly interactive?: boolean
                  readonly maxTurns?: number
                  readonly maxBudgetUsd?: number
                  readonly taskBudget?: number
                  readonly fallbackModel?: {
                    readonly id: string
                    readonly providerID: string
                    readonly variant?: string
                  }
                  readonly thinking?:
                    | { readonly type: "adaptive" }
                    | { readonly type: "disabled" }
                    | { readonly type: "enabled"; readonly budgetTokens: number }
                  readonly effort?: "low" | "medium" | "high" | "max"
                }
              }
              readonly metadata?: { readonly [x: string]: JsonValue }
            }
            readonly timeCreated: number
            readonly timeUpdated: number
          }
          readonly receipt: {
            readonly inputID: string
            readonly taskID: string
            readonly childID: string
            readonly source: {
              readonly parentSessionID: string
              readonly senderSessionID?: string
              readonly assistantMessageID: string
              readonly toolCallID: string
            }
            readonly prompt: {
              readonly text: string
              readonly subtask?: {
                readonly agent: string
                readonly description: string
                readonly prompt: string
                readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly command?: string
              }
              readonly files?: ReadonlyArray<{
                readonly uri: string
                readonly mime: string
                readonly origin?: "file" | "at-mention" | "mcp-resource"
                readonly name?: string
                readonly description?: string
                readonly blocks?: ReadonlyArray<string>
                readonly pageCount?: number
                readonly fileSize?: number
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly agents?: ReadonlyArray<{
                readonly name: string
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly additionalDirectories?: ReadonlyArray<string>
              readonly additionalDirectoryInstructions?: boolean
              readonly format?:
                | { readonly type: "text" }
                | {
                    readonly type: "json_schema"
                    readonly schema: { readonly [x: string]: JsonValue }
                    readonly retryCount?: number
                  }
              readonly system?: string
              readonly tools?: { readonly [x: string]: boolean }
              readonly execution?: {
                readonly interactive?: boolean
                readonly maxTurns?: number
                readonly maxBudgetUsd?: number
                readonly taskBudget?: number
                readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly thinking?:
                  | { readonly type: "adaptive" }
                  | { readonly type: "disabled" }
                  | { readonly type: "enabled"; readonly budgetTokens: number }
                readonly effort?: "low" | "medium" | "high" | "max"
              }
            }
            readonly delivery: "steer" | "queue"
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.agent-task.claimed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly taskID: string
          readonly outcome: {
            readonly status: "completed" | "failed" | "cancelled"
            readonly cancellationSource?: "agent" | "user"
            readonly reason: string
            readonly resultMessageID?: string
            readonly text?: string
            readonly worktree?: {
              readonly directory: string
              readonly retained: boolean
              readonly backgroundTaskIDs?: ReadonlyArray<string>
            }
            readonly inputIDs?: ReadonlyArray<string>
            readonly usage?: {
              readonly inputTokens: number
              readonly outputTokens: number
              readonly reasoningTokens: number
              readonly cacheReadTokens: number
              readonly cacheWriteTokens: number
              readonly toolUses: number
              readonly durationMs: number
            }
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.agent-task.settled"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly taskID: string
          readonly childID?: string
          readonly notification?: {
            readonly id: string
            readonly parentSessionID: string
            readonly prompt: {
              readonly text: string
              readonly subtask?: {
                readonly agent: string
                readonly description: string
                readonly prompt: string
                readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly command?: string
              }
              readonly files?: ReadonlyArray<{
                readonly uri: string
                readonly mime: string
                readonly origin?: "file" | "at-mention" | "mcp-resource"
                readonly name?: string
                readonly description?: string
                readonly blocks?: ReadonlyArray<string>
                readonly pageCount?: number
                readonly fileSize?: number
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly agents?: ReadonlyArray<{
                readonly name: string
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly additionalDirectories?: ReadonlyArray<string>
              readonly additionalDirectoryInstructions?: boolean
              readonly format?:
                | { readonly type: "text" }
                | {
                    readonly type: "json_schema"
                    readonly schema: { readonly [x: string]: JsonValue }
                    readonly retryCount?: number
                  }
              readonly system?: string
              readonly tools?: { readonly [x: string]: boolean }
              readonly execution?: {
                readonly interactive?: boolean
                readonly maxTurns?: number
                readonly maxBudgetUsd?: number
                readonly taskBudget?: number
                readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly thinking?:
                  | { readonly type: "adaptive" }
                  | { readonly type: "disabled" }
                  | { readonly type: "enabled"; readonly budgetTokens: number }
                readonly effort?: "low" | "medium" | "high" | "max"
              }
            }
            readonly metadata?: { readonly [x: string]: JsonValue }
          }
          readonly worktree?: {
            readonly directory: string
            readonly retained: boolean
            readonly backgroundTaskIDs?: ReadonlyArray<string>
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.agent-task.delivery-failed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly taskID: string
          readonly error: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.context.updated"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly text: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.synthetic"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly text: string
          readonly metadata?: { readonly [x: string]: JsonValue }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.content.replacement"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly toolUseID: string
          readonly replacement: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.shell.started"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly callID: string
          readonly command: string
          readonly resume?: boolean
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.shell.ended"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly callID: string
          readonly output: string
          readonly stderr?: string
          readonly exitCode?: number
          readonly interrupted?: boolean
          readonly persisted?: boolean
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.step.started"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly agent: string
          readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly snapshot?: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.step.ended"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly finish: string
          readonly cost: number
          readonly usageKnown?: boolean
          readonly inputBasis?: {
            readonly prefixLength: number
            readonly prefixHash: string
            readonly variableTokens: number
          }
          readonly costKnown?: boolean
          readonly tokens: {
            readonly input: number
            readonly output: number
            readonly reasoning: number
            readonly cache: { readonly read: number; readonly write: number }
          }
          readonly structured?: JsonValue
          readonly snapshot?: string
          readonly files?: ReadonlyArray<string>
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.step.failed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly error:
            | { readonly type: "unknown"; readonly message: string }
            | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.text.started"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly textID: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.text.ended"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly textID: string
          readonly text: string
          readonly phase?: "commentary" | "final_answer"
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.tool.input.started"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly callID: string
          readonly name: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.tool.input.ended"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly callID: string
          readonly text: string
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.tool.called"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly callID: string
          readonly tool: string
          readonly input: { readonly [x: string]: JsonValue }
          readonly provider: {
            readonly executed: boolean
            readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.tool.progress"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly callID: string
          readonly structured: { readonly [x: string]: JsonValue }
          readonly content: ReadonlyArray<
            | { readonly type: "text"; readonly text: string }
            | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
            | { readonly type: "tool-reference"; readonly name: string }
          >
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.tool.success"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly callID: string
          readonly structured: { readonly [x: string]: JsonValue }
          readonly content: ReadonlyArray<
            | { readonly type: "text"; readonly text: string }
            | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
            | { readonly type: "tool-reference"; readonly name: string }
          >
          readonly outputPaths?: ReadonlyArray<string>
          readonly result?: JsonValue
          readonly provider: {
            readonly executed: boolean
            readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.tool.failed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly callID: string
          readonly error: { readonly type: "unknown"; readonly message: string }
          readonly result?: JsonValue
          readonly provider: {
            readonly executed: boolean
            readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.reasoning.started"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly reasoningID: string
          readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.reasoning.ended"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly assistantMessageID: string
          readonly reasoningID: string
          readonly text: string
          readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.retried"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly compactionMessageID?: string
          readonly attempt: number
          readonly maxRetries: number
          readonly delayMs: number
          readonly error: {
            readonly message: string
            readonly statusCode?: number
            readonly isRetryable: boolean
            readonly responseHeaders?: { readonly [x: string]: string }
            readonly responseBody?: string
            readonly metadata?: { readonly [x: string]: string }
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.compaction.started"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly requestID?: string
          readonly reason: "auto" | "manual"
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.compaction.ended"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly reason: "auto" | "manual"
          readonly text: string
          readonly recent: string
          readonly tokenEstimate?: {
            readonly before: number
            readonly after: number
            readonly decision?: {
              readonly trigger: "threshold" | "overflow"
              readonly source: "estimated" | "usage-delta" | "provider-count"
              readonly threshold: number
              readonly projectedInput: number
              readonly previousInput?: number
            }
          }
          readonly transcriptPath?: string | null
          readonly discoveredTools?: ReadonlyArray<string> | null
          readonly revertContext?: { readonly sessionID: string; readonly scope: string } | null
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.compaction.failed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly messageID: string
          readonly requestID?: string
          readonly reason: "auto" | "manual"
          readonly error: string
          readonly committed?: boolean
          readonly interrupted?: boolean
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.revert.staged"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: {
          readonly timestamp: number
          readonly sessionID: string
          readonly revert: {
            readonly messageID: string
            readonly boundary?: "before" | "after"
            readonly revision?: string
            readonly messageIDs?: ReadonlyArray<string>
            readonly partIDs?: ReadonlyArray<string>
            readonly restoreFiles?: boolean
            readonly restorePaths?: ReadonlyArray<string>
            readonly partID?: string
            readonly snapshot?: string
            readonly diff?: string
            readonly files?: ReadonlyArray<{
              readonly path: string
              readonly status: "added" | "modified" | "deleted"
              readonly additions: number
              readonly deletions: number
              readonly patch: string
            }>
          }
        }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.revert.cleared"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: { readonly timestamp: number; readonly sessionID: string }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly type: "session.next.revert.committed"
        readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
        readonly location?: { readonly directory: string; readonly workspaceID?: string }
        readonly data: { readonly timestamp: number; readonly sessionID: string; readonly messageID: string }
      }
  >
  readonly hasMore: boolean
}

export type SessionsEventsInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly after?: { readonly after?: number | undefined }["after"]
}

export type SessionsEventsOutput =
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.revert.prepared"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly preparation: { readonly snapshot?: string; readonly paths: ReadonlyArray<string> }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.revert.recovered"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: { readonly timestamp: number; readonly sessionID: string }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.agent.switched"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly agent: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.model.switched"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.message.removed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: { readonly timestamp: number; readonly sessionID: string; readonly messageID: string }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.message.copied"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly message:
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number }
              readonly type: "agent-switched"
              readonly agent: string
            }
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number }
              readonly type: "model-switched"
              readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
            }
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number }
              readonly text: string
              readonly subtask?: {
                readonly agent: string
                readonly description: string
                readonly prompt: string
                readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly command?: string
              }
              readonly files?: ReadonlyArray<{
                readonly uri: string
                readonly mime: string
                readonly origin?: "file" | "at-mention" | "mcp-resource"
                readonly name?: string
                readonly description?: string
                readonly blocks?: ReadonlyArray<string>
                readonly pageCount?: number
                readonly fileSize?: number
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly agents?: ReadonlyArray<{
                readonly name: string
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly additionalDirectories?: ReadonlyArray<string>
              readonly additionalDirectoryInstructions?: boolean
              readonly format?:
                | { readonly type: "text" }
                | {
                    readonly type: "json_schema"
                    readonly schema: { readonly [x: string]: unknown }
                    readonly retryCount?: number
                  }
              readonly system?: string
              readonly tools?: { readonly [x: string]: boolean }
              readonly execution?: {
                readonly interactive?: boolean
                readonly maxTurns?: number
                readonly maxBudgetUsd?: number
                readonly taskBudget?: number
                readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly thinking?:
                  | { readonly type: "adaptive" }
                  | { readonly type: "disabled" }
                  | { readonly type: "enabled"; readonly budgetTokens: number }
                readonly effort?: "low" | "medium" | "high" | "max"
              }
              readonly type: "user"
            }
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number }
              readonly sessionID: string
              readonly text: string
              readonly type: "synthetic"
            }
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number }
              readonly type: "system"
              readonly text: string
            }
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number; readonly completed?: number }
              readonly type: "shell"
              readonly callID: string
              readonly command: string
              readonly output: string
              readonly stderr?: string
              readonly exitCode?: number
              readonly interrupted?: boolean
              readonly persisted?: boolean
            }
          | {
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number; readonly completed?: number }
              readonly type: "assistant"
              readonly agent: string
              readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly content: ReadonlyArray<
                | {
                    readonly type: "text"
                    readonly id: string
                    readonly text: string
                    readonly phase?: "commentary" | "final_answer"
                  }
                | {
                    readonly type: "reasoning"
                    readonly id: string
                    readonly text: string
                    readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
                    readonly time?: { readonly created: number; readonly completed?: number }
                  }
                | {
                    readonly type: "tool"
                    readonly id: string
                    readonly name: string
                    readonly provider?: {
                      readonly executed: boolean
                      readonly metadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
                      readonly resultMetadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
                    }
                    readonly state:
                      | { readonly status: "pending"; readonly input: string }
                      | {
                          readonly status: "running"
                          readonly input: { readonly [x: string]: unknown }
                          readonly structured: { readonly [x: string]: unknown }
                          readonly content: ReadonlyArray<
                            | { readonly type: "text"; readonly text: string }
                            | {
                                readonly type: "file"
                                readonly uri: string
                                readonly mime: string
                                readonly name?: string
                              }
                            | { readonly type: "tool-reference"; readonly name: string }
                          >
                        }
                      | {
                          readonly status: "completed"
                          readonly input: { readonly [x: string]: unknown }
                          readonly attachments?: ReadonlyArray<{
                            readonly uri: string
                            readonly mime: string
                            readonly origin?: "file" | "at-mention" | "mcp-resource"
                            readonly name?: string
                            readonly description?: string
                            readonly blocks?: ReadonlyArray<string>
                            readonly pageCount?: number
                            readonly fileSize?: number
                            readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                          }>
                          readonly content: ReadonlyArray<
                            | { readonly type: "text"; readonly text: string }
                            | {
                                readonly type: "file"
                                readonly uri: string
                                readonly mime: string
                                readonly name?: string
                              }
                            | { readonly type: "tool-reference"; readonly name: string }
                          >
                          readonly outputPaths?: ReadonlyArray<string>
                          readonly structured: { readonly [x: string]: unknown }
                          readonly result?: unknown
                        }
                      | {
                          readonly status: "error"
                          readonly input: { readonly [x: string]: unknown }
                          readonly content: ReadonlyArray<
                            | { readonly type: "text"; readonly text: string }
                            | {
                                readonly type: "file"
                                readonly uri: string
                                readonly mime: string
                                readonly name?: string
                              }
                            | { readonly type: "tool-reference"; readonly name: string }
                          >
                          readonly structured: { readonly [x: string]: unknown }
                          readonly error: { readonly type: "unknown"; readonly message: string }
                          readonly result?: unknown
                        }
                    readonly time: {
                      readonly created: number
                      readonly ran?: number
                      readonly completed?: number
                      readonly pruned?: number
                    }
                  }
              >
              readonly snapshot?: {
                readonly start?: string
                readonly end?: string
                readonly files?: ReadonlyArray<string>
              }
              readonly finish?: string
              readonly cost?: number
              readonly usageKnown?: boolean
              readonly inputBasis?: {
                readonly prefixLength: number
                readonly prefixHash: string
                readonly variableTokens: number
              }
              readonly costKnown?: boolean
              readonly tokens?: {
                readonly input: number
                readonly output: number
                readonly reasoning: number
                readonly cache: { readonly read: number; readonly write: number }
              }
              readonly structured?: unknown
              readonly error?:
                | { readonly type: "unknown"; readonly message: string }
                | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
            }
          | {
              readonly type: "compaction"
              readonly reason: "auto" | "manual"
              readonly summary: string
              readonly recent: string
              readonly tokenEstimate?: {
                readonly before: number
                readonly after: number
                readonly decision?: {
                  readonly trigger: "threshold" | "overflow"
                  readonly source: "estimated" | "usage-delta" | "provider-count"
                  readonly threshold: number
                  readonly projectedInput: number
                  readonly previousInput?: number
                }
              }
              readonly id: string
              readonly metadata?: { readonly [x: string]: unknown }
              readonly time: { readonly created: number }
            }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.moved"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly location: { readonly directory: string; readonly workspaceID?: string }
        readonly subdirectory?: string
        readonly metadata?: { readonly [x: string]: unknown } | null
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.title.updated"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly previousTitle: string
        readonly title: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.prompted"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly prompt: {
          readonly text: string
          readonly subtask?: {
            readonly agent: string
            readonly description: string
            readonly prompt: string
            readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
            readonly command?: string
          }
          readonly files?: ReadonlyArray<{
            readonly uri: string
            readonly mime: string
            readonly origin?: "file" | "at-mention" | "mcp-resource"
            readonly name?: string
            readonly description?: string
            readonly blocks?: ReadonlyArray<string>
            readonly pageCount?: number
            readonly fileSize?: number
            readonly source?: { readonly start: number; readonly end: number; readonly text: string }
          }>
          readonly agents?: ReadonlyArray<{
            readonly name: string
            readonly source?: { readonly start: number; readonly end: number; readonly text: string }
          }>
          readonly additionalDirectories?: ReadonlyArray<string>
          readonly additionalDirectoryInstructions?: boolean
          readonly format?:
            | { readonly type: "text" }
            | {
                readonly type: "json_schema"
                readonly schema: { readonly [x: string]: unknown }
                readonly retryCount?: number
              }
          readonly system?: string
          readonly tools?: { readonly [x: string]: boolean }
          readonly execution?: {
            readonly interactive?: boolean
            readonly maxTurns?: number
            readonly maxBudgetUsd?: number
            readonly taskBudget?: number
            readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
            readonly thinking?:
              | { readonly type: "adaptive" }
              | { readonly type: "disabled" }
              | { readonly type: "enabled"; readonly budgetTokens: number }
            readonly effort?: "low" | "medium" | "high" | "max"
          }
        }
        readonly delivery: "steer" | "queue"
        readonly revertRevision?: string
        readonly metadata?: { readonly [x: string]: unknown }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.prompt.admitted"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly prompt: {
          readonly text: string
          readonly subtask?: {
            readonly agent: string
            readonly description: string
            readonly prompt: string
            readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
            readonly command?: string
          }
          readonly files?: ReadonlyArray<{
            readonly uri: string
            readonly mime: string
            readonly origin?: "file" | "at-mention" | "mcp-resource"
            readonly name?: string
            readonly description?: string
            readonly blocks?: ReadonlyArray<string>
            readonly pageCount?: number
            readonly fileSize?: number
            readonly source?: { readonly start: number; readonly end: number; readonly text: string }
          }>
          readonly agents?: ReadonlyArray<{
            readonly name: string
            readonly source?: { readonly start: number; readonly end: number; readonly text: string }
          }>
          readonly additionalDirectories?: ReadonlyArray<string>
          readonly additionalDirectoryInstructions?: boolean
          readonly format?:
            | { readonly type: "text" }
            | {
                readonly type: "json_schema"
                readonly schema: { readonly [x: string]: unknown }
                readonly retryCount?: number
              }
          readonly system?: string
          readonly tools?: { readonly [x: string]: boolean }
          readonly execution?: {
            readonly interactive?: boolean
            readonly maxTurns?: number
            readonly maxBudgetUsd?: number
            readonly taskBudget?: number
            readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
            readonly thinking?:
              | { readonly type: "adaptive" }
              | { readonly type: "disabled" }
              | { readonly type: "enabled"; readonly budgetTokens: number }
            readonly effort?: "low" | "medium" | "high" | "max"
          }
        }
        readonly delivery: "steer" | "queue"
        readonly revertRevision?: string
        readonly metadata?: { readonly [x: string]: unknown }
        readonly agentTask?: {
          readonly inputID: string
          readonly taskID: string
          readonly childID: string
          readonly source: {
            readonly parentSessionID: string
            readonly senderSessionID?: string
            readonly assistantMessageID: string
            readonly toolCallID: string
          }
          readonly prompt: {
            readonly text: string
            readonly subtask?: {
              readonly agent: string
              readonly description: string
              readonly prompt: string
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly command?: string
            }
            readonly files?: ReadonlyArray<{
              readonly uri: string
              readonly mime: string
              readonly origin?: "file" | "at-mention" | "mcp-resource"
              readonly name?: string
              readonly description?: string
              readonly blocks?: ReadonlyArray<string>
              readonly pageCount?: number
              readonly fileSize?: number
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly agents?: ReadonlyArray<{
              readonly name: string
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly additionalDirectories?: ReadonlyArray<string>
            readonly additionalDirectoryInstructions?: boolean
            readonly format?:
              | { readonly type: "text" }
              | {
                  readonly type: "json_schema"
                  readonly schema: { readonly [x: string]: unknown }
                  readonly retryCount?: number
                }
            readonly system?: string
            readonly tools?: { readonly [x: string]: boolean }
            readonly execution?: {
              readonly interactive?: boolean
              readonly maxTurns?: number
              readonly maxBudgetUsd?: number
              readonly taskBudget?: number
              readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly thinking?:
                | { readonly type: "adaptive" }
                | { readonly type: "disabled" }
                | { readonly type: "enabled"; readonly budgetTokens: number }
              readonly effort?: "low" | "medium" | "high" | "max"
            }
          }
          readonly delivery: "steer" | "queue"
        }
        readonly interactive?: boolean
        readonly held?: boolean
        readonly continueRevert?: boolean
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.prompt.decided"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly decision: "release" | "cancel"
        readonly reason?: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.agent-task.reserved"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly task: {
          readonly taskID: string
          readonly childID: string
          readonly source: {
            readonly parentSessionID: string
            readonly senderSessionID?: string
            readonly assistantMessageID: string
            readonly toolCallID: string
          }
          readonly inputID: string
          readonly authorization: string
          readonly name: string
          readonly description: string
          readonly agent: string
          readonly parentAgent?: string
          readonly reportTo?: { readonly sessionID: string; readonly taskID?: string }
          readonly query: {
            readonly interactive?: boolean
            readonly background?: boolean
            readonly name?: string
            readonly contextMode?: "fresh" | "fork"
            readonly isolation?: "worktree"
            readonly maxTurns?: number
            readonly maxOutputTokens?: number
            readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          }
          readonly state: "preparing" | "running" | "closing" | "settled"
          readonly outcome?: {
            readonly status: "completed" | "failed" | "cancelled"
            readonly cancellationSource?: "agent" | "user"
            readonly reason: string
            readonly resultMessageID?: string
            readonly text?: string
            readonly worktree?: {
              readonly directory: string
              readonly retained: boolean
              readonly backgroundTaskIDs?: ReadonlyArray<string>
            }
            readonly inputIDs?: ReadonlyArray<string>
            readonly usage?: {
              readonly inputTokens: number
              readonly outputTokens: number
              readonly reasoningTokens: number
              readonly cacheReadTokens: number
              readonly cacheWriteTokens: number
              readonly toolUses: number
              readonly durationMs: number
            }
          }
          readonly deliveryError?: string
          readonly notification?: {
            readonly id: string
            readonly parentSessionID: string
            readonly prompt: {
              readonly text: string
              readonly subtask?: {
                readonly agent: string
                readonly description: string
                readonly prompt: string
                readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly command?: string
              }
              readonly files?: ReadonlyArray<{
                readonly uri: string
                readonly mime: string
                readonly origin?: "file" | "at-mention" | "mcp-resource"
                readonly name?: string
                readonly description?: string
                readonly blocks?: ReadonlyArray<string>
                readonly pageCount?: number
                readonly fileSize?: number
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly agents?: ReadonlyArray<{
                readonly name: string
                readonly source?: { readonly start: number; readonly end: number; readonly text: string }
              }>
              readonly additionalDirectories?: ReadonlyArray<string>
              readonly additionalDirectoryInstructions?: boolean
              readonly format?:
                | { readonly type: "text" }
                | {
                    readonly type: "json_schema"
                    readonly schema: { readonly [x: string]: unknown }
                    readonly retryCount?: number
                  }
              readonly system?: string
              readonly tools?: { readonly [x: string]: boolean }
              readonly execution?: {
                readonly interactive?: boolean
                readonly maxTurns?: number
                readonly maxBudgetUsd?: number
                readonly taskBudget?: number
                readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
                readonly thinking?:
                  | { readonly type: "adaptive" }
                  | { readonly type: "disabled" }
                  | { readonly type: "enabled"; readonly budgetTokens: number }
                readonly effort?: "low" | "medium" | "high" | "max"
              }
            }
            readonly metadata?: { readonly [x: string]: unknown }
          }
          readonly timeCreated: number
          readonly timeUpdated: number
        }
        readonly receipt: {
          readonly inputID: string
          readonly taskID: string
          readonly childID: string
          readonly source: {
            readonly parentSessionID: string
            readonly senderSessionID?: string
            readonly assistantMessageID: string
            readonly toolCallID: string
          }
          readonly prompt: {
            readonly text: string
            readonly subtask?: {
              readonly agent: string
              readonly description: string
              readonly prompt: string
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly command?: string
            }
            readonly files?: ReadonlyArray<{
              readonly uri: string
              readonly mime: string
              readonly origin?: "file" | "at-mention" | "mcp-resource"
              readonly name?: string
              readonly description?: string
              readonly blocks?: ReadonlyArray<string>
              readonly pageCount?: number
              readonly fileSize?: number
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly agents?: ReadonlyArray<{
              readonly name: string
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly additionalDirectories?: ReadonlyArray<string>
            readonly additionalDirectoryInstructions?: boolean
            readonly format?:
              | { readonly type: "text" }
              | {
                  readonly type: "json_schema"
                  readonly schema: { readonly [x: string]: unknown }
                  readonly retryCount?: number
                }
            readonly system?: string
            readonly tools?: { readonly [x: string]: boolean }
            readonly execution?: {
              readonly interactive?: boolean
              readonly maxTurns?: number
              readonly maxBudgetUsd?: number
              readonly taskBudget?: number
              readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly thinking?:
                | { readonly type: "adaptive" }
                | { readonly type: "disabled" }
                | { readonly type: "enabled"; readonly budgetTokens: number }
              readonly effort?: "low" | "medium" | "high" | "max"
            }
          }
          readonly delivery: "steer" | "queue"
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.agent-task.claimed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly taskID: string
        readonly outcome: {
          readonly status: "completed" | "failed" | "cancelled"
          readonly cancellationSource?: "agent" | "user"
          readonly reason: string
          readonly resultMessageID?: string
          readonly text?: string
          readonly worktree?: {
            readonly directory: string
            readonly retained: boolean
            readonly backgroundTaskIDs?: ReadonlyArray<string>
          }
          readonly inputIDs?: ReadonlyArray<string>
          readonly usage?: {
            readonly inputTokens: number
            readonly outputTokens: number
            readonly reasoningTokens: number
            readonly cacheReadTokens: number
            readonly cacheWriteTokens: number
            readonly toolUses: number
            readonly durationMs: number
          }
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.agent-task.settled"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly taskID: string
        readonly childID?: string
        readonly notification?: {
          readonly id: string
          readonly parentSessionID: string
          readonly prompt: {
            readonly text: string
            readonly subtask?: {
              readonly agent: string
              readonly description: string
              readonly prompt: string
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly command?: string
            }
            readonly files?: ReadonlyArray<{
              readonly uri: string
              readonly mime: string
              readonly origin?: "file" | "at-mention" | "mcp-resource"
              readonly name?: string
              readonly description?: string
              readonly blocks?: ReadonlyArray<string>
              readonly pageCount?: number
              readonly fileSize?: number
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly agents?: ReadonlyArray<{
              readonly name: string
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly additionalDirectories?: ReadonlyArray<string>
            readonly additionalDirectoryInstructions?: boolean
            readonly format?:
              | { readonly type: "text" }
              | {
                  readonly type: "json_schema"
                  readonly schema: { readonly [x: string]: unknown }
                  readonly retryCount?: number
                }
            readonly system?: string
            readonly tools?: { readonly [x: string]: boolean }
            readonly execution?: {
              readonly interactive?: boolean
              readonly maxTurns?: number
              readonly maxBudgetUsd?: number
              readonly taskBudget?: number
              readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly thinking?:
                | { readonly type: "adaptive" }
                | { readonly type: "disabled" }
                | { readonly type: "enabled"; readonly budgetTokens: number }
              readonly effort?: "low" | "medium" | "high" | "max"
            }
          }
          readonly metadata?: { readonly [x: string]: unknown }
        }
        readonly worktree?: {
          readonly directory: string
          readonly retained: boolean
          readonly backgroundTaskIDs?: ReadonlyArray<string>
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.agent-task.delivery-failed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly taskID: string
        readonly error: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.context.updated"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly text: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.synthetic"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly text: string
        readonly metadata?: { readonly [x: string]: unknown }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.content.replacement"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly toolUseID: string
        readonly replacement: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.shell.started"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly callID: string
        readonly command: string
        readonly resume?: boolean
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.shell.ended"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly callID: string
        readonly output: string
        readonly stderr?: string
        readonly exitCode?: number
        readonly interrupted?: boolean
        readonly persisted?: boolean
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.step.started"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly agent: string
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly snapshot?: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.step.ended"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly finish: string
        readonly cost: number
        readonly usageKnown?: boolean
        readonly inputBasis?: {
          readonly prefixLength: number
          readonly prefixHash: string
          readonly variableTokens: number
        }
        readonly costKnown?: boolean
        readonly tokens: {
          readonly input: number
          readonly output: number
          readonly reasoning: number
          readonly cache: { readonly read: number; readonly write: number }
        }
        readonly structured?: unknown
        readonly snapshot?: string
        readonly files?: ReadonlyArray<string>
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.step.failed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly error:
          | { readonly type: "unknown"; readonly message: string }
          | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.text.started"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly textID: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.text.ended"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly textID: string
        readonly text: string
        readonly phase?: "commentary" | "final_answer"
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.tool.input.started"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly callID: string
        readonly name: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.tool.input.ended"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly callID: string
        readonly text: string
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.tool.called"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly callID: string
        readonly tool: string
        readonly input: { readonly [x: string]: unknown }
        readonly provider: {
          readonly executed: boolean
          readonly metadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.tool.progress"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly callID: string
        readonly structured: { readonly [x: string]: unknown }
        readonly content: ReadonlyArray<
          | { readonly type: "text"; readonly text: string }
          | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
          | { readonly type: "tool-reference"; readonly name: string }
        >
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.tool.success"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly callID: string
        readonly structured: { readonly [x: string]: unknown }
        readonly content: ReadonlyArray<
          | { readonly type: "text"; readonly text: string }
          | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
          | { readonly type: "tool-reference"; readonly name: string }
        >
        readonly outputPaths?: ReadonlyArray<string>
        readonly result?: unknown
        readonly provider: {
          readonly executed: boolean
          readonly metadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.tool.failed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly callID: string
        readonly error: { readonly type: "unknown"; readonly message: string }
        readonly result?: unknown
        readonly provider: {
          readonly executed: boolean
          readonly metadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.reasoning.started"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly reasoningID: string
        readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.reasoning.ended"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly assistantMessageID: string
        readonly reasoningID: string
        readonly text: string
        readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: unknown } }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.retried"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly compactionMessageID?: string
        readonly attempt: number
        readonly maxRetries: number
        readonly delayMs: number
        readonly error: {
          readonly message: string
          readonly statusCode?: number
          readonly isRetryable: boolean
          readonly responseHeaders?: { readonly [x: string]: string }
          readonly responseBody?: string
          readonly metadata?: { readonly [x: string]: string }
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.compaction.started"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly requestID?: string
        readonly reason: "auto" | "manual"
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.compaction.ended"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly reason: "auto" | "manual"
        readonly text: string
        readonly recent: string
        readonly tokenEstimate?: {
          readonly before: number
          readonly after: number
          readonly decision?: {
            readonly trigger: "threshold" | "overflow"
            readonly source: "estimated" | "usage-delta" | "provider-count"
            readonly threshold: number
            readonly projectedInput: number
            readonly previousInput?: number
          }
        }
        readonly transcriptPath?: string | undefined
        readonly discoveredTools?: ReadonlyArray<string> | undefined
        readonly revertContext?: { readonly sessionID: string; readonly scope: string } | undefined
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.compaction.failed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly messageID: string
        readonly requestID?: string
        readonly reason: "auto" | "manual"
        readonly error: string
        readonly committed?: boolean
        readonly interrupted?: boolean
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.revert.staged"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: {
        readonly timestamp: number
        readonly sessionID: string
        readonly revert: {
          readonly messageID: string
          readonly boundary?: "before" | "after"
          readonly revision?: string
          readonly messageIDs?: ReadonlyArray<string>
          readonly partIDs?: ReadonlyArray<string>
          readonly restoreFiles?: boolean
          readonly restorePaths?: ReadonlyArray<string>
          readonly partID?: string
          readonly snapshot?: string
          readonly diff?: string
          readonly files?: ReadonlyArray<{
            readonly path: string
            readonly status: "added" | "modified" | "deleted"
            readonly additions: number
            readonly deletions: number
            readonly patch: string
          }>
        }
      }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.revert.cleared"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: { readonly timestamp: number; readonly sessionID: string }
    }
  | {
      readonly id: string
      readonly metadata?: { readonly [x: string]: unknown }
      readonly type: "session.next.revert.committed"
      readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
      readonly location?: { readonly directory: string; readonly workspaceID?: string }
      readonly data: { readonly timestamp: number; readonly sessionID: string; readonly messageID: string }
    }

export type SessionsInterruptInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly inputIDs?: { readonly inputIDs?: ReadonlyArray<string> | undefined }["inputIDs"]
}

export type SessionsInterruptOutput = { readonly cancelled: ReadonlyArray<string> }

export type SessionsMessageInput = {
  readonly sessionID: { readonly sessionID: string; readonly messageID: string }["sessionID"]
  readonly messageID: { readonly sessionID: string; readonly messageID: string }["messageID"]
}

export type SessionsMessageOutput = {
  readonly data:
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "agent-switched"
        readonly agent: string
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "model-switched"
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly text: string
        readonly subtask?: {
          readonly agent: string
          readonly description: string
          readonly prompt: string
          readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly command?: string
        }
        readonly files?: ReadonlyArray<{
          readonly uri: string
          readonly mime: string
          readonly origin?: "file" | "at-mention" | "mcp-resource"
          readonly name?: string
          readonly description?: string
          readonly blocks?: ReadonlyArray<string>
          readonly pageCount?: number
          readonly fileSize?: number
          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
        }>
        readonly agents?: ReadonlyArray<{
          readonly name: string
          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
        }>
        readonly additionalDirectories?: ReadonlyArray<string>
        readonly additionalDirectoryInstructions?: boolean
        readonly format?:
          | { readonly type: "text" }
          | {
              readonly type: "json_schema"
              readonly schema: { readonly [x: string]: JsonValue }
              readonly retryCount?: number
            }
        readonly system?: string
        readonly tools?: { readonly [x: string]: boolean }
        readonly execution?: {
          readonly interactive?: boolean
          readonly maxTurns?: number
          readonly maxBudgetUsd?: number
          readonly taskBudget?: number
          readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly thinking?:
            | { readonly type: "adaptive" }
            | { readonly type: "disabled" }
            | { readonly type: "enabled"; readonly budgetTokens: number }
          readonly effort?: "low" | "medium" | "high" | "max"
        }
        readonly type: "user"
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly sessionID: string
        readonly text: string
        readonly type: "synthetic"
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "system"
        readonly text: string
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number; readonly completed?: number }
        readonly type: "shell"
        readonly callID: string
        readonly command: string
        readonly output: string
        readonly stderr?: string
        readonly exitCode?: number | "Infinity" | "-Infinity" | "NaN"
        readonly interrupted?: boolean
        readonly persisted?: boolean
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number; readonly completed?: number }
        readonly type: "assistant"
        readonly agent: string
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly content: ReadonlyArray<
          | {
              readonly type: "text"
              readonly id: string
              readonly text: string
              readonly phase?: "commentary" | "final_answer"
            }
          | {
              readonly type: "reasoning"
              readonly id: string
              readonly text: string
              readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
              readonly time?: { readonly created: number; readonly completed?: number }
            }
          | {
              readonly type: "tool"
              readonly id: string
              readonly name: string
              readonly provider?: {
                readonly executed: boolean
                readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                readonly resultMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
              }
              readonly state:
                | { readonly status: "pending"; readonly input: string }
                | {
                    readonly status: "running"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                  }
                | {
                    readonly status: "completed"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly attachments?: ReadonlyArray<{
                      readonly uri: string
                      readonly mime: string
                      readonly origin?: "file" | "at-mention" | "mcp-resource"
                      readonly name?: string
                      readonly description?: string
                      readonly blocks?: ReadonlyArray<string>
                      readonly pageCount?: number
                      readonly fileSize?: number
                      readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                    }>
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                    readonly outputPaths?: ReadonlyArray<string>
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly result?: JsonValue
                  }
                | {
                    readonly status: "error"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly error: { readonly type: "unknown"; readonly message: string }
                    readonly result?: JsonValue
                  }
              readonly time: {
                readonly created: number
                readonly ran?: number
                readonly completed?: number
                readonly pruned?: number
              }
            }
        >
        readonly snapshot?: { readonly start?: string; readonly end?: string; readonly files?: ReadonlyArray<string> }
        readonly finish?: string
        readonly cost?: number
        readonly usageKnown?: boolean
        readonly inputBasis?: {
          readonly prefixLength: number
          readonly prefixHash: string
          readonly variableTokens: number
        }
        readonly costKnown?: boolean
        readonly tokens?: {
          readonly input: number
          readonly output: number
          readonly reasoning: number
          readonly cache: { readonly read: number; readonly write: number }
        }
        readonly structured?: JsonValue
        readonly error?:
          | { readonly type: "unknown"; readonly message: string }
          | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
      }
    | {
        readonly type: "compaction"
        readonly reason: "auto" | "manual"
        readonly summary: string
        readonly recent: string
        readonly tokenEstimate?: {
          readonly before: number
          readonly after: number
          readonly decision?: {
            readonly trigger: "threshold" | "overflow"
            readonly source: "estimated" | "usage-delta" | "provider-count"
            readonly threshold: number
            readonly projectedInput: number
            readonly previousInput?: number
          }
        }
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
      }
}["data"]

export type MessagesListInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly limit?: {
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly assistantContent?: "text" | "display" | "tail" | undefined
    readonly promptLimit?: number | undefined
    readonly cursor?: string | undefined
  }["limit"]
  readonly order?: {
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly assistantContent?: "text" | "display" | "tail" | undefined
    readonly promptLimit?: number | undefined
    readonly cursor?: string | undefined
  }["order"]
  readonly assistantContent?: {
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly assistantContent?: "text" | "display" | "tail" | undefined
    readonly promptLimit?: number | undefined
    readonly cursor?: string | undefined
  }["assistantContent"]
  readonly promptLimit?: {
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly assistantContent?: "text" | "display" | "tail" | undefined
    readonly promptLimit?: number | undefined
    readonly cursor?: string | undefined
  }["promptLimit"]
  readonly cursor?: {
    readonly limit?: number | undefined
    readonly order?: "asc" | "desc" | undefined
    readonly assistantContent?: "text" | "display" | "tail" | undefined
    readonly promptLimit?: number | undefined
    readonly cursor?: string | undefined
  }["cursor"]
}

export type MessagesListOutput = {
  readonly data: ReadonlyArray<
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "agent-switched"
        readonly agent: string
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "model-switched"
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly text: string
        readonly subtask?: {
          readonly agent: string
          readonly description: string
          readonly prompt: string
          readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly command?: string
        }
        readonly files?: ReadonlyArray<{
          readonly uri: string
          readonly mime: string
          readonly origin?: "file" | "at-mention" | "mcp-resource"
          readonly name?: string
          readonly description?: string
          readonly blocks?: ReadonlyArray<string>
          readonly pageCount?: number
          readonly fileSize?: number
          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
        }>
        readonly agents?: ReadonlyArray<{
          readonly name: string
          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
        }>
        readonly additionalDirectories?: ReadonlyArray<string>
        readonly additionalDirectoryInstructions?: boolean
        readonly format?:
          | { readonly type: "text" }
          | {
              readonly type: "json_schema"
              readonly schema: { readonly [x: string]: JsonValue }
              readonly retryCount?: number
            }
        readonly system?: string
        readonly tools?: { readonly [x: string]: boolean }
        readonly execution?: {
          readonly interactive?: boolean
          readonly maxTurns?: number
          readonly maxBudgetUsd?: number
          readonly taskBudget?: number
          readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
          readonly thinking?:
            | { readonly type: "adaptive" }
            | { readonly type: "disabled" }
            | { readonly type: "enabled"; readonly budgetTokens: number }
          readonly effort?: "low" | "medium" | "high" | "max"
        }
        readonly type: "user"
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly sessionID: string
        readonly text: string
        readonly type: "synthetic"
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
        readonly type: "system"
        readonly text: string
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number; readonly completed?: number }
        readonly type: "shell"
        readonly callID: string
        readonly command: string
        readonly output: string
        readonly stderr?: string
        readonly exitCode?: number | "Infinity" | "-Infinity" | "NaN"
        readonly interrupted?: boolean
        readonly persisted?: boolean
      }
    | {
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number; readonly completed?: number }
        readonly type: "assistant"
        readonly agent: string
        readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
        readonly content: ReadonlyArray<
          | {
              readonly type: "text"
              readonly id: string
              readonly text: string
              readonly phase?: "commentary" | "final_answer"
            }
          | {
              readonly type: "reasoning"
              readonly id: string
              readonly text: string
              readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
              readonly time?: { readonly created: number; readonly completed?: number }
            }
          | {
              readonly type: "tool"
              readonly id: string
              readonly name: string
              readonly provider?: {
                readonly executed: boolean
                readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                readonly resultMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
              }
              readonly state:
                | { readonly status: "pending"; readonly input: string }
                | {
                    readonly status: "running"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                  }
                | {
                    readonly status: "completed"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly attachments?: ReadonlyArray<{
                      readonly uri: string
                      readonly mime: string
                      readonly origin?: "file" | "at-mention" | "mcp-resource"
                      readonly name?: string
                      readonly description?: string
                      readonly blocks?: ReadonlyArray<string>
                      readonly pageCount?: number
                      readonly fileSize?: number
                      readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                    }>
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                    readonly outputPaths?: ReadonlyArray<string>
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly result?: JsonValue
                  }
                | {
                    readonly status: "error"
                    readonly input: { readonly [x: string]: JsonValue }
                    readonly content: ReadonlyArray<
                      | { readonly type: "text"; readonly text: string }
                      | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
                      | { readonly type: "tool-reference"; readonly name: string }
                    >
                    readonly structured: { readonly [x: string]: JsonValue }
                    readonly error: { readonly type: "unknown"; readonly message: string }
                    readonly result?: JsonValue
                  }
              readonly time: {
                readonly created: number
                readonly ran?: number
                readonly completed?: number
                readonly pruned?: number
              }
            }
        >
        readonly snapshot?: { readonly start?: string; readonly end?: string; readonly files?: ReadonlyArray<string> }
        readonly finish?: string
        readonly cost?: number
        readonly usageKnown?: boolean
        readonly inputBasis?: {
          readonly prefixLength: number
          readonly prefixHash: string
          readonly variableTokens: number
        }
        readonly costKnown?: boolean
        readonly tokens?: {
          readonly input: number
          readonly output: number
          readonly reasoning: number
          readonly cache: { readonly read: number; readonly write: number }
        }
        readonly structured?: JsonValue
        readonly error?:
          | { readonly type: "unknown"; readonly message: string }
          | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
      }
    | {
        readonly type: "compaction"
        readonly reason: "auto" | "manual"
        readonly summary: string
        readonly recent: string
        readonly tokenEstimate?: {
          readonly before: number
          readonly after: number
          readonly decision?: {
            readonly trigger: "threshold" | "overflow"
            readonly source: "estimated" | "usage-delta" | "provider-count"
            readonly threshold: number
            readonly projectedInput: number
            readonly previousInput?: number
          }
        }
        readonly id: string
        readonly metadata?: { readonly [x: string]: JsonValue }
        readonly time: { readonly created: number }
      }
  >
  readonly promptContext?:
    | (
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number }
            readonly type: "agent-switched"
            readonly agent: string
          }
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number }
            readonly type: "model-switched"
            readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
          }
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number }
            readonly text: string
            readonly subtask?: {
              readonly agent: string
              readonly description: string
              readonly prompt: string
              readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly command?: string
            }
            readonly files?: ReadonlyArray<{
              readonly uri: string
              readonly mime: string
              readonly origin?: "file" | "at-mention" | "mcp-resource"
              readonly name?: string
              readonly description?: string
              readonly blocks?: ReadonlyArray<string>
              readonly pageCount?: number
              readonly fileSize?: number
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly agents?: ReadonlyArray<{
              readonly name: string
              readonly source?: { readonly start: number; readonly end: number; readonly text: string }
            }>
            readonly additionalDirectories?: ReadonlyArray<string>
            readonly additionalDirectoryInstructions?: boolean
            readonly format?:
              | { readonly type: "text" }
              | {
                  readonly type: "json_schema"
                  readonly schema: { readonly [x: string]: JsonValue }
                  readonly retryCount?: number
                }
            readonly system?: string
            readonly tools?: { readonly [x: string]: boolean }
            readonly execution?: {
              readonly interactive?: boolean
              readonly maxTurns?: number
              readonly maxBudgetUsd?: number
              readonly taskBudget?: number
              readonly fallbackModel?: { readonly id: string; readonly providerID: string; readonly variant?: string }
              readonly thinking?:
                | { readonly type: "adaptive" }
                | { readonly type: "disabled" }
                | { readonly type: "enabled"; readonly budgetTokens: number }
              readonly effort?: "low" | "medium" | "high" | "max"
            }
            readonly type: "user"
          }
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number }
            readonly sessionID: string
            readonly text: string
            readonly type: "synthetic"
          }
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number }
            readonly type: "system"
            readonly text: string
          }
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number; readonly completed?: number }
            readonly type: "shell"
            readonly callID: string
            readonly command: string
            readonly output: string
            readonly stderr?: string
            readonly exitCode?: number | "Infinity" | "-Infinity" | "NaN"
            readonly interrupted?: boolean
            readonly persisted?: boolean
          }
        | {
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number; readonly completed?: number }
            readonly type: "assistant"
            readonly agent: string
            readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string }
            readonly content: ReadonlyArray<
              | {
                  readonly type: "text"
                  readonly id: string
                  readonly text: string
                  readonly phase?: "commentary" | "final_answer"
                }
              | {
                  readonly type: "reasoning"
                  readonly id: string
                  readonly text: string
                  readonly providerMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                  readonly time?: { readonly created: number; readonly completed?: number }
                }
              | {
                  readonly type: "tool"
                  readonly id: string
                  readonly name: string
                  readonly provider?: {
                    readonly executed: boolean
                    readonly metadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                    readonly resultMetadata?: { readonly [x: string]: { readonly [x: string]: JsonValue } }
                  }
                  readonly state:
                    | { readonly status: "pending"; readonly input: string }
                    | {
                        readonly status: "running"
                        readonly input: { readonly [x: string]: JsonValue }
                        readonly structured: { readonly [x: string]: JsonValue }
                        readonly content: ReadonlyArray<
                          | { readonly type: "text"; readonly text: string }
                          | {
                              readonly type: "file"
                              readonly uri: string
                              readonly mime: string
                              readonly name?: string
                            }
                          | { readonly type: "tool-reference"; readonly name: string }
                        >
                      }
                    | {
                        readonly status: "completed"
                        readonly input: { readonly [x: string]: JsonValue }
                        readonly attachments?: ReadonlyArray<{
                          readonly uri: string
                          readonly mime: string
                          readonly origin?: "file" | "at-mention" | "mcp-resource"
                          readonly name?: string
                          readonly description?: string
                          readonly blocks?: ReadonlyArray<string>
                          readonly pageCount?: number
                          readonly fileSize?: number
                          readonly source?: { readonly start: number; readonly end: number; readonly text: string }
                        }>
                        readonly content: ReadonlyArray<
                          | { readonly type: "text"; readonly text: string }
                          | {
                              readonly type: "file"
                              readonly uri: string
                              readonly mime: string
                              readonly name?: string
                            }
                          | { readonly type: "tool-reference"; readonly name: string }
                        >
                        readonly outputPaths?: ReadonlyArray<string>
                        readonly structured: { readonly [x: string]: JsonValue }
                        readonly result?: JsonValue
                      }
                    | {
                        readonly status: "error"
                        readonly input: { readonly [x: string]: JsonValue }
                        readonly content: ReadonlyArray<
                          | { readonly type: "text"; readonly text: string }
                          | {
                              readonly type: "file"
                              readonly uri: string
                              readonly mime: string
                              readonly name?: string
                            }
                          | { readonly type: "tool-reference"; readonly name: string }
                        >
                        readonly structured: { readonly [x: string]: JsonValue }
                        readonly error: { readonly type: "unknown"; readonly message: string }
                        readonly result?: JsonValue
                      }
                  readonly time: {
                    readonly created: number
                    readonly ran?: number
                    readonly completed?: number
                    readonly pruned?: number
                  }
                }
            >
            readonly snapshot?: {
              readonly start?: string
              readonly end?: string
              readonly files?: ReadonlyArray<string>
            }
            readonly finish?: string
            readonly cost?: number
            readonly usageKnown?: boolean
            readonly inputBasis?: {
              readonly prefixLength: number
              readonly prefixHash: string
              readonly variableTokens: number
            }
            readonly costKnown?: boolean
            readonly tokens?: {
              readonly input: number
              readonly output: number
              readonly reasoning: number
              readonly cache: { readonly read: number; readonly write: number }
            }
            readonly structured?: JsonValue
            readonly error?:
              | { readonly type: "unknown"; readonly message: string }
              | { readonly type: "structured_output"; readonly message: string; readonly retries: number }
          }
        | {
            readonly type: "compaction"
            readonly reason: "auto" | "manual"
            readonly summary: string
            readonly recent: string
            readonly tokenEstimate?: {
              readonly before: number
              readonly after: number
              readonly decision?: {
                readonly trigger: "threshold" | "overflow"
                readonly source: "estimated" | "usage-delta" | "provider-count"
                readonly threshold: number
                readonly projectedInput: number
                readonly previousInput?: number
              }
            }
            readonly id: string
            readonly metadata?: { readonly [x: string]: JsonValue }
            readonly time: { readonly created: number }
          }
      )
    | null
  readonly imageCopies?: ReadonlyArray<{
    readonly messageID: string
    readonly block: number
    readonly file: number
  }> | null
  readonly cursor: { readonly previous?: string | null; readonly next?: string | null }
}

export type ModelsListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type ModelsListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly providerID: string
    readonly family?: string
    readonly name: string
    readonly api:
      | {
          readonly id: string
          readonly type: "aisdk"
          readonly package: string
          readonly url?: string
          readonly settings?: { readonly [x: string]: JsonValue }
        }
      | {
          readonly id: string
          readonly type: "native"
          readonly url?: string
          readonly settings: { readonly [x: string]: JsonValue }
        }
    readonly capabilities: {
      readonly tools: boolean
      readonly reasoning?: boolean
      readonly input: ReadonlyArray<string>
      readonly output: ReadonlyArray<string>
    }
    readonly thinking?: {
      readonly mode: "effort" | "budget" | "google-level" | "anthropic-adaptive" | "anthropic-budget-effort"
      readonly efforts: ReadonlyArray<"minimal" | "low" | "medium" | "high" | "xhigh" | "max">
      readonly defaultLevel?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
      readonly effortMap?: { readonly [x: string]: string }
      readonly supportsDisplay?: boolean
      readonly effortRouting?: { readonly [x: string]: string }
      readonly effortBudgets?: { readonly [x: string]: number | "Infinity" | "-Infinity" | "NaN" }
      readonly suppressWhenOff?: boolean
      readonly requiresEffort?: boolean
    }
    readonly effortInfo?: {
      readonly status: "known" | "unknown" | "unsupported" | "disabled"
      readonly source: "config" | "endpoint" | "catalog" | "family"
    }
    readonly contextInfo?: { readonly source: "config" | "endpoint" | "catalog" | "fallback" }
    readonly compat?: { readonly [x: string]: JsonValue }
    readonly requestModelId?: string
    readonly omitMaxOutputTokens?: boolean
    readonly autoCompactTokens?: number
    readonly request: {
      readonly headers: { readonly [x: string]: string }
      readonly body: { readonly [x: string]: JsonValue }
      readonly variant?: string
    }
    readonly variants: ReadonlyArray<{
      readonly id: string
      readonly headers: { readonly [x: string]: string }
      readonly body: { readonly [x: string]: JsonValue }
    }>
    readonly time: { readonly released: number }
    readonly cost: ReadonlyArray<{
      readonly tier?: { readonly type: "context"; readonly size: number }
      readonly input: number
      readonly output: number
      readonly cache: { readonly read: number; readonly write: number }
    }>
    readonly status: "alpha" | "beta" | "deprecated" | "active"
    readonly enabled: boolean
    readonly limit: { readonly context: number; readonly input?: number; readonly output: number }
  }>
}

export type ProvidersListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type ProvidersListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly integrationID?: string
    readonly name: string
    readonly disabled?: boolean
    readonly api:
      | {
          readonly type: "aisdk"
          readonly package: string
          readonly url?: string
          readonly settings?: { readonly [x: string]: JsonValue }
        }
      | { readonly type: "native"; readonly url?: string; readonly settings: { readonly [x: string]: JsonValue } }
    readonly request: {
      readonly headers: { readonly [x: string]: string }
      readonly body: { readonly [x: string]: JsonValue }
    }
  }>
}

export type ProvidersGetInput = {
  readonly providerID: { readonly providerID: string }["providerID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type ProvidersGetOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: {
    readonly id: string
    readonly integrationID?: string
    readonly name: string
    readonly disabled?: boolean
    readonly api:
      | {
          readonly type: "aisdk"
          readonly package: string
          readonly url?: string
          readonly settings?: { readonly [x: string]: JsonValue }
        }
      | { readonly type: "native"; readonly url?: string; readonly settings: { readonly [x: string]: JsonValue } }
    readonly request: {
      readonly headers: { readonly [x: string]: string }
      readonly body: { readonly [x: string]: JsonValue }
    }
  }
}

export type IntegrationsListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type IntegrationsListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly methods: ReadonlyArray<
      | {
          readonly id: string
          readonly type: "oauth"
          readonly label: string
          readonly prompts?: ReadonlyArray<
            | {
                readonly type: "text"
                readonly key: string
                readonly message: string
                readonly placeholder?: string
                readonly when?: { readonly key: string; readonly op: "eq" | "neq"; readonly value: string }
              }
            | {
                readonly type: "select"
                readonly key: string
                readonly message: string
                readonly options: ReadonlyArray<{
                  readonly label: string
                  readonly value: string
                  readonly hint?: string
                }>
                readonly when?: { readonly key: string; readonly op: "eq" | "neq"; readonly value: string }
              }
          >
        }
      | { readonly type: "key"; readonly label?: string }
      | { readonly type: "env"; readonly names: ReadonlyArray<string> }
    >
    readonly connections: ReadonlyArray<
      | { readonly type: "credential"; readonly id: string; readonly label: string }
      | { readonly type: "env"; readonly name: string }
    >
  }>
}

export type IntegrationsGetInput = {
  readonly integrationID: { readonly integrationID: string }["integrationID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type IntegrationsGetOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: {
    readonly id: string
    readonly name: string
    readonly methods: ReadonlyArray<
      | {
          readonly id: string
          readonly type: "oauth"
          readonly label: string
          readonly prompts?: ReadonlyArray<
            | {
                readonly type: "text"
                readonly key: string
                readonly message: string
                readonly placeholder?: string
                readonly when?: { readonly key: string; readonly op: "eq" | "neq"; readonly value: string }
              }
            | {
                readonly type: "select"
                readonly key: string
                readonly message: string
                readonly options: ReadonlyArray<{
                  readonly label: string
                  readonly value: string
                  readonly hint?: string
                }>
                readonly when?: { readonly key: string; readonly op: "eq" | "neq"; readonly value: string }
              }
          >
        }
      | { readonly type: "key"; readonly label?: string }
      | { readonly type: "env"; readonly names: ReadonlyArray<string> }
    >
    readonly connections: ReadonlyArray<
      | { readonly type: "credential"; readonly id: string; readonly label: string }
      | { readonly type: "env"; readonly name: string }
    >
  } | null
}

export type IntegrationsConnectKeyInput = {
  readonly integrationID: { readonly integrationID: string }["integrationID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly key: { readonly key: string; readonly label?: string | undefined }["key"]
  readonly label?: { readonly key: string; readonly label?: string | undefined }["label"]
}

export type IntegrationsConnectKeyOutput = void

export type IntegrationsConnectOauthInput = {
  readonly integrationID: { readonly integrationID: string }["integrationID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly methodID: {
    readonly methodID: string
    readonly inputs: { readonly [x: string]: string }
    readonly label?: string | undefined
  }["methodID"]
  readonly inputs: {
    readonly methodID: string
    readonly inputs: { readonly [x: string]: string }
    readonly label?: string | undefined
  }["inputs"]
  readonly label?: {
    readonly methodID: string
    readonly inputs: { readonly [x: string]: string }
    readonly label?: string | undefined
  }["label"]
}

export type IntegrationsConnectOauthOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: {
    readonly attemptID: string
    readonly url: string
    readonly instructions: string
    readonly mode: "auto" | "code"
    readonly time: {
      readonly created: number | "Infinity" | "-Infinity" | "NaN"
      readonly expires: number | "Infinity" | "-Infinity" | "NaN"
    }
  }
}

export type IntegrationsAttemptStatusInput = {
  readonly attemptID: { readonly attemptID: string }["attemptID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type IntegrationsAttemptStatusOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data:
    | {
        readonly status: "pending"
        readonly time: {
          readonly created: number | "Infinity" | "-Infinity" | "NaN"
          readonly expires: number | "Infinity" | "-Infinity" | "NaN"
        }
      }
    | {
        readonly status: "complete"
        readonly time: {
          readonly created: number | "Infinity" | "-Infinity" | "NaN"
          readonly expires: number | "Infinity" | "-Infinity" | "NaN"
        }
      }
    | {
        readonly status: "failed"
        readonly message: string
        readonly time: {
          readonly created: number | "Infinity" | "-Infinity" | "NaN"
          readonly expires: number | "Infinity" | "-Infinity" | "NaN"
        }
      }
    | {
        readonly status: "expired"
        readonly time: {
          readonly created: number | "Infinity" | "-Infinity" | "NaN"
          readonly expires: number | "Infinity" | "-Infinity" | "NaN"
        }
      }
}

export type IntegrationsAttemptCompleteInput = {
  readonly attemptID: { readonly attemptID: string }["attemptID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly code?: { readonly code?: string | undefined }["code"]
}

export type IntegrationsAttemptCompleteOutput = void

export type IntegrationsAttemptCancelInput = {
  readonly attemptID: { readonly attemptID: string }["attemptID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type IntegrationsAttemptCancelOutput = void

export type CredentialsUpdateInput = {
  readonly credentialID: { readonly credentialID: string }["credentialID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly label: { readonly label: string }["label"]
}

export type CredentialsUpdateOutput = void

export type CredentialsRemoveInput = {
  readonly credentialID: { readonly credentialID: string }["credentialID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type CredentialsRemoveOutput = void

export type PermissionsListRequestsInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type PermissionsListRequestsOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly sessionID: string
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
  }>
}

export type PermissionsListSavedInput = {
  readonly projectID?: { readonly projectID?: string | undefined }["projectID"]
}

export type PermissionsListSavedOutput = {
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly projectID: string
    readonly action: string
    readonly resource: string
  }>
}["data"]

export type PermissionsRemoveSavedInput = { readonly id: { readonly id: string }["id"] }

export type PermissionsRemoveSavedOutput = void

export type PermissionsCreateInput = {
  readonly sessionID: { readonly sessionID: string }["sessionID"]
  readonly id?: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["id"]
  readonly action: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["action"]
  readonly resources: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["resources"]
  readonly save?: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["save"]
  readonly metadata?: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["metadata"]
  readonly source?: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["source"]
  readonly agent?: {
    readonly id?: string | null
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
    readonly agent?: string | null
  }["agent"]
}

export type PermissionsCreateOutput = {
  readonly data: { readonly id: string; readonly effect: "allow" | "deny" | "ask" }
}["data"]

export type PermissionsListInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type PermissionsListOutput = {
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly sessionID: string
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
  }>
}["data"]

export type PermissionsGetInput = {
  readonly sessionID: { readonly sessionID: string; readonly requestID: string }["sessionID"]
  readonly requestID: { readonly sessionID: string; readonly requestID: string }["requestID"]
}

export type PermissionsGetOutput = {
  readonly data: {
    readonly id: string
    readonly sessionID: string
    readonly action: string
    readonly resources: ReadonlyArray<string>
    readonly save?: ReadonlyArray<string>
    readonly metadata?: { readonly [x: string]: JsonValue }
    readonly source?: { readonly type: "tool"; readonly messageID: string; readonly callID: string }
  }
}["data"]

export type PermissionsReplyInput = {
  readonly sessionID: { readonly sessionID: string; readonly requestID: string }["sessionID"]
  readonly requestID: { readonly sessionID: string; readonly requestID: string }["requestID"]
  readonly reply: {
    readonly reply: "once" | "always" | "reject"
    readonly message?: string | undefined
    readonly updatedInput?: { readonly [x: string]: unknown } | undefined
  }["reply"]
  readonly message?: {
    readonly reply: "once" | "always" | "reject"
    readonly message?: string | undefined
    readonly updatedInput?: { readonly [x: string]: unknown } | undefined
  }["message"]
  readonly updatedInput?: {
    readonly reply: "once" | "always" | "reject"
    readonly message?: string | undefined
    readonly updatedInput?: { readonly [x: string]: unknown } | undefined
  }["updatedInput"]
}

export type PermissionsReplyOutput = void

export type FilesListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
    readonly path?: string | undefined
  }["location"]
  readonly path?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
    readonly path?: string | undefined
  }["path"]
}

export type FilesListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{ readonly path: string; readonly type: "file" | "directory" }>
}

export type FilesFindInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
    readonly query: string
    readonly type?: "file" | "directory" | undefined
    readonly limit?: number | undefined
  }["location"]
  readonly query: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
    readonly query: string
    readonly type?: "file" | "directory" | undefined
    readonly limit?: number | undefined
  }["query"]
  readonly type?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
    readonly query: string
    readonly type?: "file" | "directory" | undefined
    readonly limit?: number | undefined
  }["type"]
  readonly limit?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
    readonly query: string
    readonly type?: "file" | "directory" | undefined
    readonly limit?: number | undefined
  }["limit"]
}

export type FilesFindOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{ readonly path: string; readonly type: "file" | "directory" }>
}

export type CommandsListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type CommandsListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly name: string
    readonly template: string
    readonly description?: string
    readonly agent?: string
    readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
    readonly subtask?: boolean
  }>
}

export type SkillsListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type SkillsListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly name: string
    readonly description?: string
    readonly slash?: boolean
    readonly mode?: "on" | "name-only" | "user-only" | "off"
    readonly disableModelInvocation?: boolean
    readonly userInvocable?: boolean
    readonly hooks?: {
      readonly PreToolUse?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostToolUse?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostToolUseFailure?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PermissionDenied?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Notification?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly UserPromptSubmit?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SessionStart?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SessionEnd?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Stop?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly StopFailure?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SubagentStart?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SubagentStop?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PreCompact?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostCompact?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PermissionRequest?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Setup?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TeammateIdle?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TaskCreated?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TaskCompleted?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Elicitation?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly ElicitationResult?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly ConfigChange?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly WorktreeCreate?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly WorktreeRemove?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly InstructionsLoaded?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly CwdChanged?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly FileChanged?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
    }
    readonly location: string
    readonly content: string
  }>
}

export type SkillsUpdateModeInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly name: {
    readonly name: string
    readonly mode: "on" | "name-only" | "user-only" | "off"
    readonly scope?: "project" | "global" | undefined
  }["name"]
  readonly mode: {
    readonly name: string
    readonly mode: "on" | "name-only" | "user-only" | "off"
    readonly scope?: "project" | "global" | undefined
  }["mode"]
  readonly scope?: {
    readonly name: string
    readonly mode: "on" | "name-only" | "user-only" | "off"
    readonly scope?: "project" | "global" | undefined
  }["scope"]
}

export type SkillsUpdateModeOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly name: string
    readonly description?: string
    readonly slash?: boolean
    readonly mode?: "on" | "name-only" | "user-only" | "off"
    readonly disableModelInvocation?: boolean
    readonly userInvocable?: boolean
    readonly hooks?: {
      readonly PreToolUse?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostToolUse?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostToolUseFailure?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PermissionDenied?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Notification?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly UserPromptSubmit?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SessionStart?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SessionEnd?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Stop?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly StopFailure?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SubagentStart?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly SubagentStop?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PreCompact?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PostCompact?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly PermissionRequest?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Setup?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TeammateIdle?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TaskCreated?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly TaskCompleted?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly Elicitation?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly ElicitationResult?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly ConfigChange?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly WorktreeCreate?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly WorktreeRemove?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly InstructionsLoaded?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly CwdChanged?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
      readonly FileChanged?: ReadonlyArray<{
        readonly matcher?: string | null
        readonly hooks: ReadonlyArray<
          | {
              readonly type: "command"
              readonly command: string
              readonly if?: string | null
              readonly shell?: "bash" | "powershell" | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
              readonly async?: boolean | null
              readonly asyncRewake?: boolean | null
            }
          | {
              readonly type: "prompt"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "agent"
              readonly prompt: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly model?: string | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
          | {
              readonly type: "http"
              readonly url: string
              readonly if?: string | null
              readonly timeout?: number | "Infinity" | "-Infinity" | "NaN" | null
              readonly headers?: { readonly [x: string]: string } | null
              readonly allowedEnvVars?: ReadonlyArray<string> | null
              readonly statusMessage?: string | null
              readonly once?: boolean | null
            }
        >
      }> | null
    }
    readonly location: string
    readonly content: string
  }>
}

export type EventsSubscribeOutput = StodexEventEncoded

export type PtysListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type PtysListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly command: string
    readonly args: ReadonlyArray<string>
    readonly cwd: string
    readonly status: "running" | "exited"
    readonly pid: number
    readonly exitCode?: number
  }>
}

export type PtysCreateInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly command?: {
    readonly command?: string
    readonly args?: ReadonlyArray<string>
    readonly cwd?: string
    readonly title?: string
    readonly env?: { readonly [x: string]: string }
  }["command"]
  readonly args?: {
    readonly command?: string
    readonly args?: ReadonlyArray<string>
    readonly cwd?: string
    readonly title?: string
    readonly env?: { readonly [x: string]: string }
  }["args"]
  readonly cwd?: {
    readonly command?: string
    readonly args?: ReadonlyArray<string>
    readonly cwd?: string
    readonly title?: string
    readonly env?: { readonly [x: string]: string }
  }["cwd"]
  readonly title?: {
    readonly command?: string
    readonly args?: ReadonlyArray<string>
    readonly cwd?: string
    readonly title?: string
    readonly env?: { readonly [x: string]: string }
  }["title"]
  readonly env?: {
    readonly command?: string
    readonly args?: ReadonlyArray<string>
    readonly cwd?: string
    readonly title?: string
    readonly env?: { readonly [x: string]: string }
  }["env"]
}

export type PtysCreateOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: {
    readonly id: string
    readonly title: string
    readonly command: string
    readonly args: ReadonlyArray<string>
    readonly cwd: string
    readonly status: "running" | "exited"
    readonly pid: number
    readonly exitCode?: number
  }
}

export type PtysGetInput = {
  readonly ptyID: { readonly ptyID: string }["ptyID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type PtysGetOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: {
    readonly id: string
    readonly title: string
    readonly command: string
    readonly args: ReadonlyArray<string>
    readonly cwd: string
    readonly status: "running" | "exited"
    readonly pid: number
    readonly exitCode?: number
  }
}

export type PtysUpdateInput = {
  readonly ptyID: { readonly ptyID: string }["ptyID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly title?: {
    readonly title?: string
    readonly size?: { readonly rows: number; readonly cols: number }
  }["title"]
  readonly size?: { readonly title?: string; readonly size?: { readonly rows: number; readonly cols: number } }["size"]
}

export type PtysUpdateOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: {
    readonly id: string
    readonly title: string
    readonly command: string
    readonly args: ReadonlyArray<string>
    readonly cwd: string
    readonly status: "running" | "exited"
    readonly pid: number
    readonly exitCode?: number
  }
}

export type PtysRemoveInput = {
  readonly ptyID: { readonly ptyID: string }["ptyID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type PtysRemoveOutput = void

export type QuestionsListRequestsInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type QuestionsListRequestsOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly sessionID: string
    readonly questions: ReadonlyArray<{
      readonly question: string
      readonly header: string
      readonly options: ReadonlyArray<{
        readonly label: string
        readonly description: string
        readonly preview?: string
      }>
      readonly multiple?: boolean
      readonly custom?: boolean
    }>
    readonly tool?: { readonly messageID: string; readonly callID: string }
  }>
}

export type QuestionsListInput = { readonly sessionID: { readonly sessionID: string }["sessionID"] }

export type QuestionsListOutput = {
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly sessionID: string
    readonly questions: ReadonlyArray<{
      readonly question: string
      readonly header: string
      readonly options: ReadonlyArray<{
        readonly label: string
        readonly description: string
        readonly preview?: string
      }>
      readonly multiple?: boolean
      readonly custom?: boolean
    }>
    readonly tool?: { readonly messageID: string; readonly callID: string }
  }>
}["data"]

export type QuestionsReplyInput = {
  readonly sessionID: { readonly sessionID: string; readonly requestID: string }["sessionID"]
  readonly requestID: { readonly sessionID: string; readonly requestID: string }["requestID"]
  readonly answers: {
    readonly answers: ReadonlyArray<ReadonlyArray<string>>
    readonly annotations?: { readonly [x: string]: { readonly preview?: string; readonly notes?: string } }
    readonly attachments?: ReadonlyArray<{
      readonly type: "image"
      readonly data: string
      readonly mediaType: string
      readonly filename?: string
      readonly dimensions?: {
        readonly originalWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly originalHeight?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayHeight?: number | "Infinity" | "-Infinity" | "NaN"
      }
    }>
    readonly feedback?: string
  }["answers"]
  readonly annotations?: {
    readonly answers: ReadonlyArray<ReadonlyArray<string>>
    readonly annotations?: { readonly [x: string]: { readonly preview?: string; readonly notes?: string } }
    readonly attachments?: ReadonlyArray<{
      readonly type: "image"
      readonly data: string
      readonly mediaType: string
      readonly filename?: string
      readonly dimensions?: {
        readonly originalWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly originalHeight?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayHeight?: number | "Infinity" | "-Infinity" | "NaN"
      }
    }>
    readonly feedback?: string
  }["annotations"]
  readonly attachments?: {
    readonly answers: ReadonlyArray<ReadonlyArray<string>>
    readonly annotations?: { readonly [x: string]: { readonly preview?: string; readonly notes?: string } }
    readonly attachments?: ReadonlyArray<{
      readonly type: "image"
      readonly data: string
      readonly mediaType: string
      readonly filename?: string
      readonly dimensions?: {
        readonly originalWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly originalHeight?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayHeight?: number | "Infinity" | "-Infinity" | "NaN"
      }
    }>
    readonly feedback?: string
  }["attachments"]
  readonly feedback?: {
    readonly answers: ReadonlyArray<ReadonlyArray<string>>
    readonly annotations?: { readonly [x: string]: { readonly preview?: string; readonly notes?: string } }
    readonly attachments?: ReadonlyArray<{
      readonly type: "image"
      readonly data: string
      readonly mediaType: string
      readonly filename?: string
      readonly dimensions?: {
        readonly originalWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly originalHeight?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayWidth?: number | "Infinity" | "-Infinity" | "NaN"
        readonly displayHeight?: number | "Infinity" | "-Infinity" | "NaN"
      }
    }>
    readonly feedback?: string
  }["feedback"]
}

export type QuestionsReplyOutput = void

export type QuestionsRejectInput = {
  readonly sessionID: { readonly sessionID: string; readonly requestID: string }["sessionID"]
  readonly requestID: { readonly sessionID: string; readonly requestID: string }["requestID"]
}

export type QuestionsRejectOutput = void

export type ReferencesListInput = {
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type ReferencesListOutput = {
  readonly location: {
    readonly directory: string
    readonly workspaceID?: string
    readonly project: { readonly id: string; readonly directory: string }
  }
  readonly data: ReadonlyArray<{
    readonly name: string
    readonly path: string
    readonly description?: string
    readonly hidden?: boolean
    readonly source:
      | { readonly type: "local"; readonly path: string; readonly description?: string; readonly hidden?: boolean }
      | {
          readonly type: "git"
          readonly repository: string
          readonly branch?: string
          readonly description?: string
          readonly hidden?: boolean
        }
  }>
}

export type ProjectCopiesCreateInput = {
  readonly projectID: { readonly projectID: string }["projectID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly strategy: { readonly strategy: string; readonly directory: string; readonly name?: string }["strategy"]
  readonly directory: { readonly strategy: string; readonly directory: string; readonly name?: string }["directory"]
  readonly name?: { readonly strategy: string; readonly directory: string; readonly name?: string }["name"]
}

export type ProjectCopiesCreateOutput = { readonly directory: string }

export type ProjectCopiesRemoveInput = {
  readonly projectID: { readonly projectID: string }["projectID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
  readonly directory: { readonly directory: string; readonly force: boolean }["directory"]
  readonly force: { readonly directory: string; readonly force: boolean }["force"]
}

export type ProjectCopiesRemoveOutput = void

export type ProjectCopiesRefreshInput = {
  readonly projectID: { readonly projectID: string }["projectID"]
  readonly location?: {
    readonly location?: { readonly directory?: string | undefined; readonly workspace?: string | undefined } | undefined
  }["location"]
}

export type ProjectCopiesRefreshOutput = void
