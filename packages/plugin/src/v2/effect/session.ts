import type { ModelRef, Prompt } from "@opencode-ai/sdk/v2/types"
import type { Hooks } from "./registration.js"

export type ModelMessagePart =
  | {
      type: "text"
      text: string
      cache?: { type: "ephemeral" | "persistent"; ttlSeconds?: number }
      metadata?: Record<string, unknown>
      providerMetadata?: Record<string, Record<string, unknown>>
    }
  | {
      type: "media"
      mediaType: string
      data: string | Uint8Array
      filename?: string
      metadata?: Record<string, unknown>
    }
  | {
      type: "tool-call"
      id: string
      name: string
      input: unknown
      providerExecuted?: boolean
      metadata?: Record<string, unknown>
      providerMetadata?: Record<string, Record<string, unknown>>
    }
  | {
      type: "tool-result"
      id: string
      name: string
      result?: {
        type: "json" | "text" | "error" | "content"
        value: unknown
      }
      providerExecuted?: boolean
      cache?: { type: "ephemeral" | "persistent"; ttlSeconds?: number }
      metadata?: Record<string, unknown>
      providerMetadata?: Record<string, Record<string, unknown>>
    }
  | {
      type: "reasoning"
      text: string
      encrypted?: string
      metadata?: Record<string, unknown>
      providerMetadata?: Record<string, Record<string, unknown>>
    }

export type ModelMessage = {
  id?: string
  role: "system" | "user" | "assistant" | "tool"
  content: ModelMessagePart[]
  metadata?: Record<string, unknown>
  native?: Record<string, unknown>
}

export type RequestModel = {
  readonly id: string
  readonly providerID: string
  readonly variant?: string
  readonly protocol: string
}

export type RequestMessage = {
  readonly id: string
  readonly prompt: Prompt
}

type RequestContext = {
  readonly sessionID: string
  readonly agent: string
  readonly model: RequestModel
  readonly message: RequestMessage | undefined
}

export type SessionHookSpec = {
  message: {
    readonly sessionID: string
    readonly agent?: string
    readonly model?: ModelRef
    readonly messageID: string
    readonly delivery: "steer" | "queue"
    prompt: Prompt
  }
  messages: RequestContext & {
    messages: ModelMessage[]
  }
  system: RequestContext & {
    system: string[]
  }
  params: RequestContext & {
    temperature: number | undefined
    topP: number | undefined
    topK: number | undefined
    maxOutputTokens: number | undefined
    options: Record<string, unknown>
  }
  headers: RequestContext & {
    headers: Record<string, string>
  }
}

export type SessionHooks = Hooks<SessionHookSpec>
