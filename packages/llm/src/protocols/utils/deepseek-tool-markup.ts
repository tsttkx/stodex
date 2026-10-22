import { Effect, Option, Schema, Stream } from "effect"
import { randomUUID } from "node:crypto"
import { LLMEvent, type LLMError, type LLMRequest } from "../../schema"
import { ProviderShared } from "../shared"

const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const opening = /^<[|｜]{1,2}DSML[|｜]{1,2}\s*(?:calls|function_calls)>/
const prefixes = ["<|DSML|calls>", "<|DSML|function_calls>"]

/**
 * Some DeepSeek gateways put a complete DSML call envelope in output text.
 * Recover only an envelope occupying the whole text block, for an advertised
 * tool, through canonical tool-call events. Dispatch/validation/permissions stay
 * with the caller. Quoted examples and ordinary prose are never executed.
 */
export function recover(request: LLMRequest, source: Stream.Stream<LLMEvent, LLMError>) {
  if (!/deepseek/i.test(`${request.model.provider}/${request.model.id}`)) return source
  return Stream.unwrap(Effect.sync(() => {
    const state = {
      mode: "prefix" as "prefix" | "text" | "markup",
      text: "",
      start: undefined as Extract<LLMEvent, { type: "text-start" }> | undefined,
      nativeTools: false,
      recovered: false,
    }
    const error = (message: string) => ProviderShared.eventError(request.model.route.id, `Invalid DeepSeek tool markup: ${message}`)
    return source.pipe(Stream.mapAccumEffect(() => state, (current, event) => Effect.gen(function* () {
      const emit: LLMEvent[] = []
      if (event.type === "tool-input-start" || event.type === "tool-call") {
        current.nativeTools = true
        if (current.mode === "markup") return yield* error("mixed native and textual calls")
      }
      if (event.type === "text-start" && current.mode !== "text") {
        if (current.start) return yield* error("multiple text blocks")
        current.start = event
        return [current, emit] as const
      }
      if (event.type === "text-delta" && current.mode !== "text") {
        current.text += event.text
        if (current.text.length > 1_048_576) return yield* error("envelope exceeds 1 MiB")
        const text = current.text.trimStart()
        if (opening.test(text)) current.mode = "markup"
        if (current.mode === "markup") {
          if (current.nativeTools) return yield* error("mixed native and textual calls")
          return [current, emit] as const
        }
        if (!text || prefixes.some((prefix) =>
          prefix.startsWith(text.replaceAll("｜", "|").replaceAll("||", "|").replace(/\s/g, ""))))
          return [current, emit] as const
        if (/^<[|｜]{1,2}DSML/.test(text)) return yield* error("unsupported opening tag")
        current.mode = "text"
        if (current.start) emit.push(current.start)
        emit.push(LLMEvent.textDelta({ ...event, text: current.text }))
        current.text = ""
        return [current, emit] as const
      }
      if (event.type === "text-end" && current.mode !== "text") {
        if (current.mode === "markup") return [current, emit] as const
        if (/[|｜]D(?:S(?:M(?:L)?)?)?/.test(current.text)) return yield* error("incomplete opening tag")
        if (current.start) emit.push(current.start, LLMEvent.textDelta({ id: current.start.id, text: current.text }))
        current.mode = "text"
      }
      if (event.type === "step-finish" && current.mode === "markup") {
        if (event.reason !== "stop" && event.reason !== "tool-calls") return yield* error("incomplete response")
        const calls = decode(current.text, request)
        if (!calls) return yield* error("malformed envelope or unavailable tool; no textual calls were executed")
        calls.forEach((call) => {
          const id = `call_dsml_${randomUUID()}`
          emit.push(
            LLMEvent.toolInputStart({ id, name: call.name }),
            LLMEvent.toolInputDelta({ id, name: call.name, text: encode(call.input) }),
            LLMEvent.toolInputEnd({ id, name: call.name }),
            LLMEvent.toolCall({ id, name: call.name, input: call.input }),
          )
        })
        current.recovered = true
        emit.push(LLMEvent.stepFinish({ ...event, reason: "tool-calls" }))
        return [current, emit] as const
      }
      if (event.type === "finish" && current.mode === "markup") {
        if (!current.recovered) return yield* error("missing completed call envelope")
        emit.push(LLMEvent.finish({ ...event, reason: "tool-calls" }))
        return [current, emit] as const
      }
      emit.push(event)
      return [current, emit] as const
    })))
  }))
}

function decode(text: string, request: LLMRequest) {
  if (request.toolChoice?.type === "none") return
  // Normalize delimiters in tag tokens only: shell pipes and parameter strings
  // must retain their original bytes.
  const normalized = text.trim().replace(/<(\/?)[|｜]{1,2}DSML[|｜]{1,2}\s*(calls|function_calls|invoke|parameter)([^>]*)>/g,
    (_, close: string, tag: string, attributes: string) => `<${close}${tag}${attributes}>`)
  const envelope = /^<(calls|function_calls)>([\s\S]*)<\/\1>$/.exec(normalized)
  if (!envelope) return
  const calls: Array<{ name: string; input: Record<string, unknown> }> = []
  let remaining = envelope[2]!.trim()
  while (remaining) {
    const invoke = /^<invoke(\s[^>]*)>([\s\S]*?)<\/invoke>/.exec(remaining)
    const attributes = invoke && decodeAttributes(invoke[1]!, ["name"])
    if (!invoke || !attributes || calls.length >= 64 || !request.tools.some((tool) => tool.name === attributes.name)) return
    if (request.toolChoice?.type === "tool" && request.toolChoice.name !== attributes.name) return
    const entries: Array<[string, unknown]> = []
    let parameters = invoke[2]!.trim()
    while (parameters) {
      const parameter = /^<parameter(\s[^>]*)>([\s\S]*?)<\/parameter>/.exec(parameters)
      const fields = parameter && decodeAttributes(parameter[1]!, ["name", "string"])
      if (!parameter || !fields || !["true", "false"].includes(fields.string!) ||
        entries.some(([name]) => name === fields.name) ||
        ["__proto__", "constructor", "prototype"].includes(fields.name!)) return
      const value = fields.string === "true" ? Option.some(parameter[2]!) : json(parameter[2]!)
      if (Option.isNone(value)) return
      entries.push([fields.name!, value.value])
      parameters = parameters.slice(parameter[0].length).trim()
    }
    calls.push({ name: attributes.name!, input: Object.fromEntries(entries) })
    remaining = remaining.slice(invoke[0].length).trim()
  }
  return calls.length ? calls : undefined
}

// Attribute order/spacing is not semantic. Unknown or repeated attributes are
// still rejected; parameter contents never pass through this normalization.
function decodeAttributes(text: string, expected: string[]) {
  const entries: Array<[string, string]> = []
  let remaining = text
  while (remaining.trim()) {
    const match = /^\s+(\w+)\s*=\s*"([^"]*)"/.exec(remaining)
    if (!match || !expected.includes(match[1]!) || entries.some(([name]) => name === match[1])) return
    entries.push([match[1]!, match[2]!])
    remaining = remaining.slice(match[0].length)
  }
  return entries.length === expected.length ? Object.fromEntries(entries) : undefined
}

export * as DeepSeekToolMarkup from "./deepseek-tool-markup"
