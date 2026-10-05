import type { ZenData } from "@opencode-ai/console-core/model.js"
import type { CommonChunk } from "./provider"
import { readEvent } from "./sse"

type Usage = {
  input_tokens?: number
  output_tokens?: number
  prompt_tokens?: number
  completion_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
  prompt_tokens_details?: { cached_tokens?: number; cache_creation_input_tokens?: number }
  output_tokens_details?: { reasoning_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

type Item = {
  type?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  text?: string
  refusal?: string
  input?: Record<string, unknown>
}

type Packet = {
  type?: string
  id?: string
  model?: string
  created?: number
  created_at?: number
  index?: number
  output_index?: number
  content_index?: number
  item?: Item
  content_block?: Item
  part?: Item
  delta?: string | { type?: string; text?: string; partial_json?: string; stop_reason?: string }
  choices?: CommonChunk["choices"]
  usage?: Usage
  message?: Packet
  response?: Packet
  output?: Item[]
  status?: string
  incomplete_details?: { reason?: string }
  error?: { type?: string; code?: string; message?: string }
  code?: string
}

type Block = {
  key: string
  index: number
  kind: "text" | "tool" | "refusal"
  id: string
  name: string
  text: string
  toolIndex: number
  closed: boolean
  started: boolean
  stopped: boolean
  sent: number
}

/** A converter belongs to one HTTP response, including its final usage-only frame. */
export function createStreamConverter(from: ZenData.Format, to: ZenData.Format) {
  const state = {
    id: "",
    model: "",
    created: Math.floor(Date.now() / 1000),
    started: false,
    ended: false,
    reason: "",
    sequence: 0,
    cursor: 0,
    outputCursor: 0,
    usage: { input: 0, output: 0, cached: 0, written: 0, reasoning: 0 },
  }
  const blocks: Block[] = []
  const byKey = new Map<string, Block>()

  function block(key: string, kind: Block["kind"], item?: Item) {
    const existing = byKey.get(key)
    if (existing) return existing
    const value: Block = {
      key,
      kind,
      index: blocks.length,
      id: item?.call_id ?? item?.id ?? `call_${crypto.randomUUID()}`,
      name: item?.name ?? "",
      text: "",
      toolIndex: blocks.filter((entry) => entry.kind === "tool").length,
      closed: false,
      started: false,
      stopped: false,
      sent: 0,
    }
    blocks.push(value)
    byKey.set(key, value)
    return value
  }

  function usage(value?: Usage) {
    if (!value) return
    state.usage.input = value.input_tokens ?? value.prompt_tokens ?? state.usage.input
    state.usage.output = value.output_tokens ?? value.completion_tokens ?? state.usage.output
    state.usage.cached =
      value.cache_read_input_tokens ??
      value.input_tokens_details?.cached_tokens ??
      value.prompt_tokens_details?.cached_tokens ??
      state.usage.cached
    state.usage.written =
      value.cache_creation_input_tokens ??
      value.prompt_tokens_details?.cache_creation_input_tokens ??
      state.usage.written
    state.usage.reasoning =
      value.output_tokens_details?.reasoning_tokens ??
      value.completion_tokens_details?.reasoning_tokens ??
      state.usage.reasoning
  }

  function event(type: string, value: Record<string, unknown> = {}) {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...(to === "openai" ? { sequence_number: state.sequence++ } : {}), ...value })}`
  }

  function chat(delta: Record<string, unknown>, finish_reason: string | null = null) {
    return `data: ${JSON.stringify({ id: state.id, object: "chat.completion.chunk", model: state.model, created: state.created, choices: [{ index: 0, delta, finish_reason }] })}`
  }

  function totals() {
    const input = state.usage.input + (from === "anthropic" ? state.usage.cached + state.usage.written : 0)
    return { input, output: state.usage.output, total: input + state.usage.output }
  }

  function anthropicUsage() {
    return {
      input_tokens: totals().input - state.usage.cached - state.usage.written,
      output_tokens: state.usage.output,
      cache_read_input_tokens: state.usage.cached,
      cache_creation_input_tokens: state.usage.written,
    }
  }

  function output(value: Block, complete: boolean) {
    const status = complete
      ? state.reason === "length" || state.reason === "content_filter"
        ? "incomplete"
        : "completed"
      : "in_progress"
    if (value.kind === "tool")
      return {
        type: "function_call",
        id: `fc_${value.index}_${state.id}`,
        call_id: value.id,
        name: value.name,
        arguments: complete ? value.text : "",
        status,
      }
    return {
      type: "message",
      id: `msg_${value.index}_${state.id}`,
      role: "assistant",
      status,
      content: complete ? [content(value)] : [],
    }
  }

  function content(value: Block, text = value.text) {
    return value.kind === "refusal"
      ? { type: "refusal", refusal: text }
      : { type: "output_text", text, annotations: [], logprobs: [] }
  }

  function response(complete: boolean) {
    const count = totals()
    const incomplete = state.reason === "length" || state.reason === "content_filter"
    return {
      id: state.id,
      object: "response",
      created_at: state.created,
      model: state.model,
      status: complete ? (incomplete ? "incomplete" : "completed") : "in_progress",
      error: null,
      incomplete_details:
        complete && incomplete ? { reason: state.reason === "length" ? "max_output_tokens" : "content_filter" } : null,
      output: complete ? blocks.map((value) => output(value, true)) : [],
      usage: complete
        ? {
            input_tokens: count.input,
            output_tokens: count.output,
            total_tokens: count.total,
            input_tokens_details: { cached_tokens: state.usage.cached },
            output_tokens_details: { reasoning_tokens: state.usage.reasoning },
          }
        : null,
    }
  }

  function start() {
    if (state.started) return []
    state.started = true
    state.id ||= `msg_${crypto.randomUUID()}`
    if (to === "anthropic")
      return [
        event("message_start", {
          message: {
            id: state.id,
            type: "message",
            role: "assistant",
            model: state.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: anthropicUsage(),
          },
        }),
      ]
    if (to === "openai")
      return [
        event("response.created", { response: response(false) }),
        event("response.in_progress", { response: response(false) }),
      ]
    return [chat({ role: "assistant", content: "" })]
  }

  function render() {
    const result: string[] = []
    // Anthropic SDK callbacks address the last open block. Buffer later parallel
    // tool blocks until the preceding block closes, while streaming that block.
    for (const value of blocks) {
      if (value.stopped || (to === "anthropic" && value.index !== state.cursor)) continue
      if (value.kind === "tool" && (!value.name || !value.text) && !value.closed) continue
      if (!value.started) {
        if (to === "openai" && value.index !== state.outputCursor) continue
        value.started = true
        if (to === "anthropic")
          result.push(
            event("content_block_start", {
              index: value.index,
              content_block:
                value.kind === "tool"
                  ? { type: "tool_use", id: value.id, name: value.name, input: {} }
                  : { type: "text", text: "" },
            }),
          )
        if (to === "openai") {
          state.outputCursor++
          result.push(event("response.output_item.added", { output_index: value.index, item: output(value, false) }))
          if (value.kind !== "tool")
            result.push(
              event("response.content_part.added", {
                output_index: value.index,
                item_id: `msg_${value.index}_${state.id}`,
                content_index: 0,
                part: content(value, ""),
              }),
            )
        }
        if (to === "oa-compat" && value.kind === "tool")
          result.push(
            chat({
              tool_calls: [
                {
                  index: value.toolIndex,
                  id: value.id,
                  type: "function",
                  function: { name: value.name, arguments: "" },
                },
              ],
            }),
          )
      }
      const delta = value.text.slice(value.sent)
      value.sent = value.text.length
      if (delta) {
        if (to === "anthropic")
          result.push(
            event("content_block_delta", {
              index: value.index,
              delta:
                value.kind === "tool"
                  ? { type: "input_json_delta", partial_json: delta }
                  : { type: "text_delta", text: delta },
            }),
          )
        if (to === "openai")
          result.push(
            event(
              value.kind === "tool"
                ? "response.function_call_arguments.delta"
                : value.kind === "refusal"
                  ? "response.refusal.delta"
                  : "response.output_text.delta",
              {
                item_id: `${value.kind === "tool" ? "fc" : "msg"}_${value.index}_${state.id}`,
                output_index: value.index,
                ...(value.kind !== "tool" ? { content_index: 0, logprobs: [] } : {}),
                delta,
              },
            ),
          )
        if (to === "oa-compat")
          result.push(
            chat(
              value.kind === "tool"
                ? { tool_calls: [{ index: value.toolIndex, function: { arguments: delta } }] }
                : { [value.kind === "refusal" ? "refusal" : "content"]: delta },
            ),
          )
      }
      if (!value.closed) continue
      value.stopped = true
      if (to === "anthropic") {
        result.push(event("content_block_stop", { index: value.index }))
        state.cursor++
      }
      if (to === "openai") {
        const detail = {
          item_id: `${value.kind === "tool" ? "fc" : "msg"}_${value.index}_${state.id}`,
          output_index: value.index,
        }
        if (value.kind === "tool")
          result.push(
            event("response.function_call_arguments.done", { ...detail, name: value.name, arguments: value.text }),
          )
        if (value.kind !== "tool") {
          result.push(
            event(value.kind === "refusal" ? "response.refusal.done" : "response.output_text.done", {
              ...detail,
              content_index: 0,
              [value.kind === "refusal" ? "refusal" : "text"]: value.text,
              logprobs: [],
            }),
          )
          result.push(event("response.content_part.done", { ...detail, content_index: 0, part: content(value) }))
        }
        result.push(event("response.output_item.done", { output_index: value.index, item: output(value, true) }))
      }
    }
    return result
  }

  function failure(message: string, code = "api_error") {
    state.ended = true
    if (to === "anthropic") return event("error", { error: { type: code, message } })
    if (to === "openai") return event("error", { code, message, param: null, error: { code, message } })
    return `data: ${JSON.stringify({ error: { type: code, code, message } })}`
  }

  function finish() {
    if (from === to || state.ended) return ""
    if (!state.reason) return failure("Provider stream ended before a completion event")
    blocks.forEach((value) => {
      value.closed = true
    })
    const result = [...start(), ...render()]
    state.ended = true
    if (to === "anthropic") {
      result.push(
        event("message_delta", {
          delta: {
            stop_reason:
              state.reason === "tool_calls"
                ? "tool_use"
                : state.reason === "length"
                  ? "max_tokens"
                  : state.reason === "content_filter"
                    ? "refusal"
                    : "end_turn",
            stop_sequence: null,
          },
          usage: anthropicUsage(),
        }),
        event("message_stop"),
      )
    }
    if (to === "openai")
      result.push(
        event(
          state.reason === "length" || state.reason === "content_filter" ? "response.incomplete" : "response.completed",
          { response: response(true) },
        ),
      )
    if (to === "oa-compat") {
      const count = totals()
      result.push(
        chat({}, state.reason),
        `data: ${JSON.stringify({ id: state.id, object: "chat.completion.chunk", created: state.created, model: state.model, choices: [], usage: { prompt_tokens: count.input, completion_tokens: count.output, total_tokens: count.total, prompt_tokens_details: { cached_tokens: state.usage.cached }, completion_tokens_details: { reasoning_tokens: state.usage.reasoning } } })}`,
        "data: [DONE]",
      )
    }
    return result.join("\n\n")
  }

  const convert = (part: string) => {
    if (from === to) return part
    if (state.ended) return ""
    const parsed = readEvent(part)
    if (!parsed.data) return ""
    if (parsed.data === "[DONE]") return finish()
    const json: Packet | null = JSON.parse(parsed.data)
    if (!json || typeof json !== "object") return ""
    const type = json.type ?? parsed.event
    if (json.error || type === "error" || type === "response.failed") {
      const error = json.error ?? json.response?.error
      const message = error?.message ?? (typeof json.message === "string" ? json.message : "Provider stream failed")
      return failure(message, error?.type ?? error?.code ?? json.code)
    }
    const metadata = json.message ?? json.response ?? json
    if (!state.started) {
      state.id = metadata.id ?? state.id
      state.model = metadata.model ?? state.model
      state.created = metadata.created_at ?? metadata.created ?? state.created
    }
    usage(metadata.usage)
    if (from === "anthropic") {
      const key = `block:${json.index ?? 0}`
      if (type === "content_block_start" && json.content_block) {
        const item = json.content_block
        if (item.type === "text") block(key, "text").text = item.text ?? ""
        if (item.type === "tool_use")
          block(key, "tool", item).text = item.input && Object.keys(item.input).length ? JSON.stringify(item.input) : ""
      }
      if (type === "content_block_delta" && typeof json.delta === "object") {
        const value = byKey.get(key)
        if (value) value.text += json.delta.text ?? json.delta.partial_json ?? ""
      }
      if (type === "content_block_stop") {
        const value = byKey.get(key)
        if (value) value.closed = true
      }
      if (type === "message_delta" && typeof json.delta === "object" && json.delta.stop_reason) {
        state.reason =
          json.delta.stop_reason === "tool_use"
            ? "tool_calls"
            : json.delta.stop_reason === "max_tokens"
              ? "length"
              : json.delta.stop_reason === "refusal"
                ? "content_filter"
                : "stop"
      }
      if (type === "message_stop") return finish()
      if (type !== "message_start" && !type?.startsWith("content_block") && type !== "message_delta") return ""
    }
    if (from === "openai") {
      const key = `item:${json.output_index ?? 0}`
      if (type === "response.output_item.added" && json.item?.type === "function_call")
        block(key, "tool", json.item).text = json.item.arguments ?? ""
      if (type === "response.content_part.added" && json.part) {
        if (json.part.type === "output_text")
          block(`${key}:${json.content_index ?? 0}`, "text").text = json.part.text ?? ""
        if (json.part.type === "refusal")
          block(`${key}:${json.content_index ?? 0}`, "refusal").text = json.part.refusal ?? ""
      }
      if (type === "response.output_text.delta" && typeof json.delta === "string")
        block(`${key}:${json.content_index ?? 0}`, "text").text += json.delta
      if (type === "response.refusal.delta" && typeof json.delta === "string")
        block(`${key}:${json.content_index ?? 0}`, "refusal").text += json.delta
      if (type === "response.function_call_arguments.delta" && typeof json.delta === "string") {
        const value = byKey.get(key)
        if (value) value.text += json.delta
      }
      if (type === "response.output_item.done")
        blocks
          .filter((value) => value.key === key || value.key.startsWith(`${key}:`))
          .forEach((value) => {
            value.closed = true
          })
      if (type === "response.completed" || type === "response.incomplete") {
        state.reason =
          json.response?.incomplete_details?.reason === "max_output_tokens"
            ? "length"
            : json.response?.incomplete_details?.reason === "content_filter"
              ? "content_filter"
              : blocks.some((value) => value.kind === "tool")
                ? "tool_calls"
                : "stop"
        return finish()
      }
      if (
        type !== "response.created" &&
        !type?.startsWith("response.output_") &&
        !type?.startsWith("response.content_part.") &&
        !type?.startsWith("response.function_call_arguments.") &&
        !type?.startsWith("response.refusal.")
      )
        return ""
    }
    if (from === "oa-compat") {
      if (json.choices?.some((choice) => choice.index !== 0))
        return failure("Cannot convert multiple choices to a single response")
      for (const choice of json.choices ?? []) {
        const delta = choice.delta
        if (delta?.content) {
          const previous = blocks.at(-1)
          const value =
            previous?.kind === "text" && !previous.closed ? previous : block(`text:${blocks.length}`, "text")
          value.text += delta.content
        }
        if (delta?.refusal) block("refusal", "refusal").text += delta.refusal
        for (const tool of delta?.tool_calls ?? []) {
          blocks
            .filter((value) => value.kind !== "tool")
            .forEach((value) => {
              value.closed = true
            })
          const value = block(`tool:${tool.index}`, "tool", { id: tool.id })
          if (tool.id) value.id = tool.id
          value.name += tool.function?.name ?? ""
          value.text += tool.function?.arguments ?? ""
        }
        if (choice.finish_reason) {
          state.reason = choice.finish_reason
          blocks.forEach((value) => {
            value.closed = true
          })
        }
      }
      if (!json.choices?.length && !json.usage) return ""
    }
    return [...start(), ...render()].join("\n\n")
  }
  return Object.assign(convert, { finish })
}
