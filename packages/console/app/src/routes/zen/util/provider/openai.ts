import { ProviderHelper, CommonRequest, CommonResponse } from "./provider"
import { readEvent } from "./sse"

type Usage = {
  input_tokens?: number
  input_tokens_details?: {
    cached_tokens?: number
  }
  output_tokens?: number
  output_tokens_details?: {
    reasoning_tokens?: number
  }
  total_tokens?: number
}

export const openaiHelper: ProviderHelper = ({ workspaceID }) => ({
  format: "openai",
  modifyUrl: (providerApi: string) => providerApi + "/responses",
  modifyHeaders: (headers: Headers, apiKey: string, _stickyId: string) => {
    headers.set("authorization", `Bearer ${apiKey}`)
  },
  modifyBody: (body: Record<string, any>) => body,
  createBinaryStreamDecoder: () => undefined,
  createUsageParser: () => {
    let usage: Usage

    return {
      parse: (chunk: string) => {
        const event = readEvent(chunk)
        if (!event.data) return

        let json
        try {
          json = JSON.parse(event.data) as { type?: string; response?: { usage?: Usage } } | null
        } catch {
          return
        }

        if (!["response.completed", "response.incomplete"].includes(json?.type ?? event.event ?? "")) return
        if (!json?.response?.usage) return
        usage = json.response.usage
      },
      retrieve: () => usage,
    }
  },
  extractUsage: (response: any) => response.usage ?? response.response?.usage,
  normalizeUsage: (usage: Usage) => {
    const inputTokens = usage.input_tokens ?? 0
    const outputTokens = usage.output_tokens ?? 0
    const reasoningTokens = usage.output_tokens_details?.reasoning_tokens ?? undefined
    const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? undefined
    return {
      inputTokens: inputTokens - (cacheReadTokens ?? 0),
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWrite5mTokens: undefined,
      cacheWrite1hTokens: undefined,
    }
  },
})

export function fromOpenaiRequest(body: any): CommonRequest {
  if (!body || typeof body !== "object") return body

  const toImg = (p: any) => {
    if (!p || typeof p !== "object") return undefined
    if ((p as any).type === "image_url" && (p as any).image_url)
      return { type: "image_url", image_url: (p as any).image_url }
    if ((p as any).type === "input_image" && (p as any).image_url)
      return { type: "image_url", image_url: { url: p.image_url } }
    const s = (p as any).source
    if (!s || typeof s !== "object") return undefined
    if ((s as any).type === "url" && typeof (s as any).url === "string")
      return { type: "image_url", image_url: { url: (s as any).url } }
    if (
      (s as any).type === "base64" &&
      typeof (s as any).media_type === "string" &&
      typeof (s as any).data === "string"
    )
      return {
        type: "image_url",
        image_url: { url: `data:${(s as any).media_type};base64,${(s as any).data}` },
      }
    return undefined
  }

  const msgs: any[] = []
  if (typeof body.instructions === "string" && body.instructions.length > 0)
    msgs.push({ role: "system", content: body.instructions })
  if (typeof body.input === "string") msgs.push({ role: "user", content: body.input })

  const inMsgs = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : []

  for (const m of inMsgs) {
    if (!m) continue

    // Responses API items without role:
    if (!(m as any).role && (m as any).type) {
      if ((m as any).type === "function_call") {
        const name = (m as any).name
        const a = (m as any).arguments
        const args = typeof a === "string" ? a : JSON.stringify(a ?? {})
        msgs.push({
          role: "assistant",
          tool_calls: [{ id: m.call_id ?? m.id, type: "function", function: { name, arguments: args } }],
        })
      }
      if ((m as any).type === "function_call_output") {
        const id = (m as any).call_id
        const out = (m as any).output
        const content = typeof out === "string" ? out : JSON.stringify(out)
        msgs.push({ role: "tool", tool_call_id: id, content })
      }
      continue
    }

    if ((m as any).role === "system" || (m as any).role === "developer") {
      const c = (m as any).content
      if (typeof c === "string" && c.length > 0) msgs.push({ role: "system", content: c })
      if (Array.isArray(c)) {
        for (const part of c) {
          if (typeof part?.text === "string" && part.text.length > 0) msgs.push({ role: "system", content: part.text })
        }
      }
      continue
    }

    if ((m as any).role === "user") {
      const c = (m as any).content
      if (typeof c === "string") {
        msgs.push({ role: "user", content: c })
      } else if (Array.isArray(c)) {
        const parts: any[] = []
        for (const p of c) {
          if (!p || !(p as any).type) continue
          if (((p as any).type === "text" || (p as any).type === "input_text") && typeof (p as any).text === "string")
            parts.push({ type: "text", text: (p as any).text })
          const ip = toImg(p)
          if (ip) parts.push(ip)
          if ((p as any).type === "tool_result") {
            const id = (p as any).tool_call_id
            const content =
              typeof (p as any).content === "string" ? (p as any).content : JSON.stringify((p as any).content)
            msgs.push({ role: "tool", tool_call_id: id, content })
          }
        }
        if (parts.length === 1 && parts[0].type === "text") msgs.push({ role: "user", content: parts[0].text })
        else if (parts.length > 0) msgs.push({ role: "user", content: parts })
      }
      continue
    }

    if ((m as any).role === "assistant") {
      const c = (m as any).content
      const out: any = { role: "assistant" }
      if (typeof c === "string" && c.length > 0) out.content = c
      if (Array.isArray(c))
        out.content = c
          .filter((part) => (part?.type === "output_text" || part?.type === "text") && typeof part.text === "string")
          .map((part) => part.text)
          .join("")
      if (Array.isArray((m as any).tool_calls)) out.tool_calls = (m as any).tool_calls
      msgs.push(out)
      continue
    }

    if ((m as any).role === "tool") {
      msgs.push({
        role: "tool",
        tool_call_id: (m as any).tool_call_id,
        content: (m as any).content,
      })
      continue
    }
  }

  const tcIn = body.tool_choice
  const tc = (() => {
    if (!tcIn) return undefined
    if (tcIn === "auto") return "auto"
    if (tcIn === "none") return "none"
    if (tcIn === "required") return "required"
    if (tcIn.type === "function" && (tcIn.name ?? tcIn.function?.name))
      return { type: "function" as const, function: { name: tcIn.name ?? tcIn.function.name } }
    return undefined
  })()

  const stop = (() => {
    const v = body.stop_sequences ?? body.stop
    if (!v) return undefined
    if (Array.isArray(v)) return v.length === 1 ? v[0] : v
    if (typeof v === "string") return v
    return undefined
  })()

  return {
    model: body.model,
    max_tokens: body.max_output_tokens ?? body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    stop,
    messages: msgs,
    stream: !!body.stream,
    tools: Array.isArray(body.tools)
      ? body.tools.map((tool: Record<string, unknown>) =>
          tool.type === "function"
            ? {
                type: "function",
                function: tool.function ?? {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                  strict: tool.strict,
                },
              }
            : tool,
        )
      : undefined,
    tool_choice: tc,
  }
}

export function toOpenaiRequest(body: CommonRequest) {
  if (!body || typeof body !== "object") return body

  const msgsIn = Array.isArray(body.messages) ? body.messages : []
  const input: any[] = []

  const toPart = (p: any) => {
    if (!p || typeof p !== "object") return undefined
    if ((p as any).type === "text" && typeof (p as any).text === "string")
      return { type: "input_text", text: (p as any).text }
    if ((p as any).type === "image_url" && (p as any).image_url)
      return { type: "input_image", image_url: p.image_url.url ?? p.image_url }
    const s = (p as any).source
    if (!s || typeof s !== "object") return undefined
    if ((s as any).type === "url" && typeof (s as any).url === "string")
      return { type: "input_image", image_url: s.url }
    if (
      (s as any).type === "base64" &&
      typeof (s as any).media_type === "string" &&
      typeof (s as any).data === "string"
    )
      return {
        type: "input_image",
        image_url: `data:${s.media_type};base64,${s.data}`,
      }
    return undefined
  }

  for (const m of msgsIn) {
    if (!m || !(m as any).role) continue

    if ((m as any).role === "system") {
      const c = (m as any).content
      if (typeof c === "string") input.push({ role: "system", content: c })
      continue
    }

    if ((m as any).role === "user") {
      const c = (m as any).content
      if (typeof c === "string") {
        input.push({ role: "user", content: [{ type: "input_text", text: c }] })
      } else if (Array.isArray(c)) {
        const parts: any[] = []
        for (const p of c) {
          const op = toPart(p)
          if (op) parts.push(op)
        }
        if (parts.length > 0) input.push({ role: "user", content: parts })
      }
      continue
    }

    if ((m as any).role === "assistant") {
      const c = (m as any).content
      if (typeof c === "string" && c.length > 0) {
        input.push({ role: "assistant", content: [{ type: "output_text", text: c }] })
      }
      if (Array.isArray((m as any).tool_calls)) {
        for (const tc of (m as any).tool_calls) {
          if ((tc as any).type === "function" && (tc as any).function) {
            const name = (tc as any).function.name
            const a = (tc as any).function.arguments
            const args = typeof a === "string" ? a : JSON.stringify(a)
            input.push({ type: "function_call", call_id: (tc as any).id, name, arguments: args })
          }
        }
      }
      continue
    }

    if ((m as any).role === "tool") {
      const out = typeof (m as any).content === "string" ? (m as any).content : JSON.stringify((m as any).content)
      input.push({ type: "function_call_output", call_id: (m as any).tool_call_id, output: out })
      continue
    }
  }

  const stop_sequences = (() => {
    const v = body.stop
    if (!v) return undefined
    if (Array.isArray(v)) return v
    if (typeof v === "string") return [v]
    return undefined
  })()

  const tcIn = body.tool_choice
  const tool_choice = (() => {
    if (!tcIn) return undefined
    if (tcIn === "auto") return "auto"
    if (tcIn === "none") return "none"
    if (tcIn === "required") return "required"
    if ((tcIn as any).type === "function" && (tcIn as any).function?.name)
      return { type: "function", name: tcIn.function.name }
    return undefined
  })()

  const tools = (() => {
    if (!Array.isArray(body.tools)) return undefined
    return body.tools.map((tool: any) => {
      if (tool.type === "function") {
        return {
          type: "function",
          name: tool.function?.name,
          description: tool.function?.description,
          parameters: tool.function?.parameters,
          strict: tool.function?.strict,
        }
      }
      return tool
    })
  })()

  return {
    model: body.model,
    input,
    max_output_tokens: body.max_tokens,
    top_p: body.top_p,
    stop_sequences,
    stream: !!body.stream,
    tools,
    tool_choice,
    include: Array.isArray((body as any).include) ? (body as any).include : undefined,
    truncation: (body as any).truncation,
    metadata: (body as any).metadata,
    store: (body as any).store,
    user: (body as any).user,
    text: { verbosity: body.model === "gpt-5-codex" ? "medium" : "low" },
    reasoning: { effort: "medium" },
  }
}

export function fromOpenaiResponse(resp: any): CommonResponse {
  if (!resp || typeof resp !== "object") return resp
  if (resp.error || resp.response?.error) return resp
  if (Array.isArray((resp as any).choices)) return resp

  const r = (resp as any).response ?? resp
  if (!r || typeof r !== "object") return resp

  const idIn = (r as any).id
  const id =
    typeof idIn === "string" ? idIn.replace(/^resp_/, "chatcmpl_") : `chatcmpl_${Math.random().toString(36).slice(2)}`
  const model = (r as any).model ?? (resp as any).model

  const out = Array.isArray((r as any).output) ? (r as any).output : []
  const text = out
    .filter((o: any) => o && o.type === "message" && Array.isArray((o as any).content))
    .flatMap((o: any) => (o as any).content)
    .filter((p: any) => p && p.type === "output_text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("")

  const tcs = out
    .filter((o: any) => o && o.type === "function_call")
    .map((o: any) => {
      const name = (o as any).name
      const a = (o as any).arguments
      const args = typeof a === "string" ? a : JSON.stringify(a ?? {})
      const tid =
        typeof o.call_id === "string" && o.call_id.length > 0
          ? o.call_id
          : (o.id ?? `toolu_${Math.random().toString(36).slice(2)}`)
      return { id: tid, type: "function" as const, function: { name, arguments: args } }
    })

  const finish = (r: string | null) => {
    if (r === "stop") return "stop"
    if (r === "tool_call" || r === "tool_calls") return "tool_calls"
    if (r === "length" || r === "max_output_tokens") return "length"
    if (r === "content_filter") return "content_filter"
    return null
  }

  const u = (r as any).usage ?? (resp as any).usage
  const usage = (() => {
    if (!u) return undefined as any
    const pt = typeof (u as any).input_tokens === "number" ? (u as any).input_tokens : undefined
    const ct = typeof (u as any).output_tokens === "number" ? (u as any).output_tokens : undefined
    const total = pt != null && ct != null ? pt + ct : undefined
    const cached = (u as any).input_tokens_details?.cached_tokens
    const details = typeof cached === "number" ? { cached_tokens: cached } : undefined
    return {
      prompt_tokens: pt,
      completion_tokens: ct,
      total_tokens: total,
      ...(details ? { prompt_tokens_details: details } : {}),
    }
  })()

  return {
    id,
    object: "chat.completion",
    created: r.created_at ?? Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          ...(text && text.length > 0 ? { content: text } : {}),
          ...(tcs.length > 0 ? { tool_calls: tcs } : {}),
        },
        finish_reason: finish(
          r.incomplete_details?.reason ??
            r.stop_reason ??
            (r.status === "completed" ? (tcs.length ? "tool_calls" : "stop") : null),
        ),
      },
    ],
    ...(usage ? { usage } : {}),
  }
}

export function toOpenaiResponse(resp: CommonResponse) {
  if (!resp || typeof resp !== "object") return resp
  if (!Array.isArray((resp as any).choices)) return resp

  const choice = (resp as any).choices[0]
  if (!choice) return resp

  const msg = choice.message
  if (!msg) return resp

  const outputItems: any[] = []
  const status =
    choice.finish_reason === "length" || choice.finish_reason === "content_filter" ? "incomplete" : "completed"

  if (typeof msg.content === "string" && msg.content.length > 0) {
    outputItems.push({
      id: `msg_${Math.random().toString(36).slice(2)}`,
      type: "message",
      status,
      role: "assistant",
      content: [{ type: "output_text", text: msg.content, annotations: [], logprobs: [] }],
    })
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if ((tc as any).type === "function" && (tc as any).function) {
        outputItems.push({
          id: (tc as any).id,
          type: "function_call",
          name: (tc as any).function.name,
          call_id: (tc as any).id,
          arguments: (tc as any).function.arguments,
          status,
        })
      }
    }
  }

  const stop_reason = (() => {
    const r = choice.finish_reason
    if (r === "stop") return "stop"
    if (r === "tool_calls") return "tool_call"
    if (r === "length") return "max_output_tokens"
    if (r === "content_filter") return "content_filter"
    return null
  })()

  const usage = (() => {
    const u = (resp as any).usage
    if (!u) return undefined
    return {
      input_tokens: u.prompt_tokens,
      output_tokens: u.completion_tokens,
      total_tokens: u.total_tokens,
      ...(u.prompt_tokens_details?.cached_tokens
        ? { input_tokens_details: { cached_tokens: u.prompt_tokens_details.cached_tokens } }
        : {}),
    }
  })()

  return {
    id: (resp as any).id?.replace(/^chatcmpl_/, "resp_") ?? `resp_${Math.random().toString(36).slice(2)}`,
    object: "response",
    model: (resp as any).model,
    created_at: resp.created,
    status,
    error: null,
    incomplete_details: status === "incomplete" ? { reason: stop_reason } : null,
    output: outputItems,
    usage,
  }
}
