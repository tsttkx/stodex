import type { AgentPartInput, FilePartInput, PromptInput, StodexClient, TextPartInput } from "@stodex-ai/sdk/v2/client"
import { ScopedKey, type ServerScope } from "./server-scope"

type Selection = {
  sessionID: string
  agent?: string
  model: { providerID: string; modelID: string }
  variant?: string
}

type Input = {
  cancelled: boolean
  handoff?: boolean
  admission?: Promise<unknown>
  observed: ReturnType<typeof Promise.withResolvers<void>>
  onObserved?: (receipt: WebPromptReceipt) => void
  onCursor?: (seq: number) => void
}

type ModelSelection = { providerID: string; id: string; variant?: string }

// The ordinary admission event may precede both its durable sync event and HTTP.
export type WebPromptReceipt = { admittedSeq?: number; cancelledSeq?: number }

type Runtime = {
  handoff?: boolean
  stops: number
  opened?: Promise<void>
  serial: Promise<unknown>
  interruption?: Promise<void>
  selection?: Promise<void>
  modelSelection?: { model: ModelSelection; pending: boolean }
  observedModel?: ModelSelection
  shell?: Promise<unknown>
  inputs: Map<string, Input>
  recovered: Set<string>
}

const sessions = new Map<string, Runtime>()

export class WebPromptUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super("Prompt admission could not be confirmed. Reopen the session before sending again.", { cause })
  }
}

function session(scope: ServerScope, sessionID: string) {
  const key = ScopedKey.from(scope, sessionID)
  const current = sessions.get(key)
  if (current) return current
  const created: Runtime = { serial: Promise.resolve(), inputs: new Map(), recovered: new Set(), stops: 0 }
  sessions.set(key, created)
  return created
}

/** HTTP and the event stream can arrive separately. Older saves must not undo a newer local choice. */
export function observeWebSessionModel(scope: ServerScope, sessionID: string, model: ModelSelection) {
  const runtime = session(scope, sessionID)
  runtime.observedModel = { ...model }
  if (!runtime.modelSelection) return true
  if (!sameModelSelection(runtime.modelSelection.model, model)) return false
  if (!runtime.modelSelection.pending) runtime.modelSelection = undefined
  return true
}

function sameModelSelection(left: ModelSelection, right: ModelSelection | undefined) {
  return left.providerID === right?.providerID && left.id === right?.id &&
    (left.variant ?? "default") === (right.variant ?? "default")
}

/** A durable event can confirm admission before its HTTP response reaches the browser. */
export function observeWebSessionInput(scope: ServerScope, sessionID: string, inputID: string, decided = false, seq?: number) {
  const runtime = sessions.get(ScopedKey.from(scope, sessionID))
  const input = runtime?.inputs.get(inputID)
  if (input && !decided && !input.cancelled) {
    if (input.onObserved) input.onObserved(seq === undefined ? {} : { admittedSeq: seq })
    else if (seq !== undefined) input.onCursor?.(seq)
  }
  input?.observed.resolve()
  if (decided) {
    runtime?.inputs.delete(inputID)
    runtime?.recovered.delete(inputID)
  }
}

/** Keep stop attached to the admitted input while the browser changes host. */
export function transferWebSessionInput(source: ServerScope, target: ServerScope, sessionID: string, inputID: string) {
  if (source === target) return
  const previous = sessions.get(ScopedKey.from(source, sessionID))
  const input = previous?.inputs.get(inputID)
  if (!input) return
  session(target, sessionID).inputs.set(inputID, input)
  previous!.inputs.delete(inputID)
}

/** Keep the server-owned runtime alive across routes, as the CLI does across views. */
export function webSessionRuntime(client: StodexClient, scope: ServerScope) {
  const open = (sessionID: string) => {
    const runtime = session(scope, sessionID)
    if (runtime.opened) return runtime.opened
    runtime.opened = client.v2.session.openRuntime({ sessionID }, { throwOnError: true }).then(
      () => undefined,
      (error: unknown) => {
        runtime.opened = undefined
        throw error
      },
    )
    return runtime.opened
  }

  const selected = async (input: Selection, request: Input) => {
    if (request.cancelled) return false
    await session(scope, input.sessionID).interruption
    await session(scope, input.sessionID).shell
    if (request.cancelled) return false
    await open(input.sessionID)
    if (request.cancelled) return false
    await client.v2.session.switchModel(
      {
        sessionID: input.sessionID,
        model: { providerID: input.model.providerID, id: input.model.modelID, variant: input.variant },
      },
      { throwOnError: true },
    )
    if (request.cancelled) return false
    if (input.agent) {
      await client.v2.session.switchAgent({ sessionID: input.sessionID, agent: input.agent }, { throwOnError: true })
    }
    return !request.cancelled
  }

  const serial = <T>(sessionID: string, run: () => Promise<T>) => {
    const runtime = session(scope, sessionID)
    const pending = runtime.serial.then(run)
    runtime.serial = pending.then(
      () => undefined,
      () => undefined,
    )
    return pending
  }

  return {
    open,
    stopped(sessionID: string) {
      return session(scope, sessionID).stops
    },
    // A reload or lost response can leave an admitted steer without a live
    // request. Stop still needs its ID, but not its prompt or attachments.
    recoverInput(sessionID: string, inputID: string) {
      session(scope, sessionID).recovered.add(inputID)
    },
    async submit(
      input: Selection & {
        id: string
        prompt: PromptInput | (() => Promise<PromptInput>)
        delivery?: "steer" | "queue"
      },
    ) {
      const runtime = session(scope, input.sessionID)
      const request: Input = { cancelled: false, handoff: true, observed: Promise.withResolvers<void>() }
      runtime.inputs.set(input.id, request)
      return serial(input.sessionID, async () => {
        await runtime.interruption
        await runtime.shell
        if (request.cancelled) return false
        const prompt = typeof input.prompt === "function" ? await input.prompt() : input.prompt
        if (request.cancelled) return false
        runtime.handoff = true
        const admitted = client.webConnection.submit({
          sessionID: input.sessionID,
          id: input.id,
          prompt,
          model: { providerID: input.model.providerID, id: input.model.modelID, variant: input.variant },
          agent: input.agent ?? "general",
          delivery: input.delivery ?? "steer",
        }, { throwOnError: false }).then(result => {
          // Older live hosts may still serve the new Web assets. Only a missing
          // endpoint permits falling back; an ambiguous failure must not resubmit.
          if (result.response?.status === 404 || result.response?.status === 405) {
            runtime.handoff = false
            request.handoff = false
            return undefined
          }
          if (!result.response) throw new WebPromptUnconfirmedError(result.error)
          if (result.error) throw result.error
          if (!result.data?.data) throw new Error("Server did not confirm prompt admission")
          return true
        })
        request.admission = admitted
        const saved = await Promise.race([admitted, request.observed.promise.then(() => true)])
        return request.cancelled ? false : saved
      }).then(result => {
        if (result === undefined || (result === false && !request.admission)) runtime.inputs.delete(input.id)
        return result
      }, (error: unknown) => {
        if (!(error instanceof WebPromptUnconfirmedError)) runtime.inputs.delete(input.id)
        throw error
      })
    },
    revert(input: { sessionID: string; messageID?: string; files?: boolean }) {
      const interrupted = webSessionRuntime(client, scope).interrupt(input.sessionID)
      void interrupted.catch(() => undefined)
      // Reserve the existing submission queue immediately so a following prompt cannot
      // be admitted before this history edit is confirmed.
      return serial(input.sessionID, async () => {
        await interrupted
        await open(input.sessionID)
        if (input.messageID) {
          return (
            await client.v2.session.revert.stage(
              {
                sessionID: input.sessionID,
                messageID: input.messageID,
                boundary: "before",
                files: input.files ?? true,
              },
              { throwOnError: true },
            )
          ).data.data
        }
        await client.v2.session.revert.clear({ sessionID: input.sessionID }, { throwOnError: true })
      })
    },
    waitForModel(sessionID: string) {
      return session(scope, sessionID).selection
    },
    switchModel(
      input: { sessionID: string; model: { providerID: string; id: string; variant?: string } },
      confirmed: () => Promise<void>,
    ) {
      const runtime = session(scope, input.sessionID)
      const selection = { model: { ...input.model }, pending: true }
      runtime.modelSelection = selection
      const pending = serial(input.sessionID, async () => {
        await runtime.interruption
        await open(input.sessionID)
        await client.v2.session.switchModel(input, { throwOnError: true })
        await confirmed()
        selection.pending = false
        if (runtime.modelSelection === selection && sameModelSelection(selection.model, runtime.observedModel)) {
          runtime.modelSelection = undefined
        }
      }).catch((error: unknown) => {
        if (runtime.modelSelection === selection) runtime.modelSelection = undefined
        throw error
      }).finally(() => {
        if (runtime.selection === pending) runtime.selection = undefined
      })
      runtime.selection = pending
      return pending
    },
    async shell(input: Selection & { id: string; command: string }) {
      const runtime = session(scope, input.sessionID)
      const request: Input = { cancelled: false, observed: Promise.withResolvers<void>() }
      runtime.inputs.set(input.id, request)
      const dispatched = await serial(input.sessionID, async () => {
        if (!(await selected(input, request))) return
        const completion = client.session.shell(
          {
            sessionID: input.sessionID,
            messageID: input.id,
            agent: input.agent,
            model: input.model,
            command: input.command,
          },
          { throwOnError: true },
        )
        runtime.shell = completion
        void completion
          .finally(() => {
            if (runtime.shell === completion) runtime.shell = undefined
          })
          .catch(() => undefined)
        return { completion }
      }).catch((error: unknown) => {
        runtime.inputs.delete(input.id)
        throw error
      })
      if (!dispatched) {
        runtime.inputs.delete(input.id)
        return false
      }
      return dispatched.completion.then(() => !request.cancelled).finally(() => runtime.inputs.delete(input.id))
    },
    async prompt(
      input: Selection & {
        id: string
        prompt: PromptInput | (() => Promise<PromptInput>)
        delivery?: "steer" | "queue"
        steerActive?: boolean
        onAdmitted?: (receipt: WebPromptReceipt) => void
        onCursor?: (seq: number) => void
      },
    ) {
      const runtime = session(scope, input.sessionID)
      const request: Input = { cancelled: false, observed: Promise.withResolvers<void>() }
      runtime.inputs.set(input.id, request)
      const live = input.steerActive && input.delivery !== "queue"
      const notify = (receipt: WebPromptReceipt) => {
        if (request.cancelled || runtime.inputs.get(input.id) !== request) return
        if (!request.onObserved) {
          if (receipt.admittedSeq !== undefined) request.onCursor?.(receipt.admittedSeq)
          return
        }
        request.onObserved = undefined
        if (receipt.admittedSeq === undefined && input.onCursor) {
          request.onCursor = seq => {
            request.onCursor = undefined
            input.onCursor?.(seq)
          }
        }
        input.onAdmitted?.(receipt)
      }
      request.onObserved = notify
      const dispatched = serial(input.sessionID, async () => {
        // A live steer belongs to the current run. Re-selecting the draft's
        // model/agent can undo a later choice and wait behind a running shell.
        if (live) {
          await runtime.interruption
          if (request.cancelled) return false
        } else if (!(await selected(input, request))) return false
        const prompt = typeof input.prompt === "function" ? await input.prompt() : input.prompt
        if (request.cancelled) return false
        const body = { sessionID: input.sessionID, id: input.id, prompt, delivery: input.delivery ?? "steer" }
        const send = () => client.v2.session.prompt(body, { throwOnError: false })
        request.admission = send().then(async first => {
          // A disconnect can lose just the receipt. V2 reconciles an exact
          // retry of the same prepared input, including its original ID.
          const retry = live && !first.response && !request.cancelled && request.onObserved &&
            runtime.inputs.get(input.id) === request
          const result = retry ? await send() : first
          if (!result.response && live) throw new WebPromptUnconfirmedError(result.error)
          if (result.error) throw result.error
          notify(result.data?.data ?? {})
          if (result.data?.data?.cancelledSeq !== undefined && runtime.inputs.get(input.id) === request) {
            runtime.inputs.delete(input.id)
            runtime.recovered.delete(input.id)
          }
        })
        const completion = Promise.race([request.admission, request.observed.promise]).then(() => !request.cancelled)
        // Preserve dispatch order, but a slow receipt must not hold the next
        // live steer. Ordinary turns still serialize selection and admission.
        if (live) return { completion }
        return await completion
      })
      return dispatched.then(result => typeof result === "boolean" ? result : result.completion).then(
        (admitted) => {
          if (!admitted && !request.admission && runtime.inputs.get(input.id) === request) runtime.inputs.delete(input.id)
          return admitted
        },
        (error: unknown) => {
          if (runtime.inputs.get(input.id) === request) {
            runtime.inputs.delete(input.id)
            if (error instanceof WebPromptUnconfirmedError && !request.cancelled) runtime.recovered.add(input.id)
          }
          throw error
        },
      )
    },
    async command(input: Selection & { id: string; command: string; arguments: string; parts: FilePartInput[] }) {
      const runtime = session(scope, input.sessionID)
      const request: Input = { cancelled: false, observed: Promise.withResolvers<void>() }
      runtime.inputs.set(input.id, request)
      const dispatched = await serial(input.sessionID, async () => {
        if (!(await selected(input, request))) return
        request.admission = client.session.command(
          {
            sessionID: input.sessionID,
            messageID: input.id,
            runtime: "v2",
            command: input.command,
            arguments: input.arguments,
            agent: input.agent,
            model: `${input.model.providerID}/${input.model.modelID}`,
            variant: input.variant,
            parts: input.parts,
          },
          { throwOnError: true, headers: { "x-stodex-interactive": "true" } },
        )
        // Commands return after execution, rather than prompt admission. Do not block steering behind them.
        return { completion: request.admission }
      }).catch((error: unknown) => {
        runtime.inputs.delete(input.id)
        throw error
      })
      if (!dispatched) {
        runtime.inputs.delete(input.id)
        return false
      }
      return dispatched.completion.then(() => !request.cancelled).finally(() => runtime.inputs.delete(input.id))
    },
    async compact(input: Selection & { requestID: string; customInstructions?: string }) {
      const runtime = session(scope, input.sessionID)
      const request: Input = { cancelled: false, observed: Promise.withResolvers<void>() }
      runtime.inputs.set(input.requestID, request)
      const dispatched = await serial(input.sessionID, async () => {
        if (!(await selected(input, request))) return
        const completion = client.v2.session.compact(
          { sessionID: input.sessionID, requestID: input.requestID, customInstructions: input.customInstructions },
          { throwOnError: true },
        )
        return { completion }
      }).catch((error: unknown) => {
        runtime.inputs.delete(input.requestID)
        throw error
      })
      if (!dispatched) {
        runtime.inputs.delete(input.requestID)
        return false
      }
      return dispatched.completion.then(() => !request.cancelled).finally(() => runtime.inputs.delete(input.requestID))
    },
    interrupt(sessionID: string) {
      const runtime = session(scope, sessionID)
      if (runtime.interruption) return runtime.interruption
      runtime.stops++
      const requests = [...runtime.inputs]
      requests.forEach(([, request]) => {
        request.cancelled = true
        // Release the local submission queue without waiting for a lost HTTP
        // receipt. New work still waits on the confirmed server interruption.
        request.observed.resolve()
      })
      const dispatched = new Set(runtime.recovered)
      for (const [id, request] of requests) if (request.admission) dispatched.add(id)
      const controller = new AbortController()
      const expired = Promise.withResolvers<never>()
      const timer = setTimeout(() => {
        const error = new Error("Interruption was not confirmed within 5 seconds. Retry stopping the session.")
        controller.abort(error)
        expired.reject(error)
      }, 5_000)
      const pending = Promise.race([
        (async () => {
          controller.signal.throwIfAborted()
          if (runtime.shell) {
            const result = await client.session.abort({ sessionID }, { throwOnError: true, signal: controller.signal })
            if (result.data !== true) throw new Error("Server did not confirm shell interruption")
          }
          const interrupt = runtime.handoff || requests.some(([, request]) => request.handoff)
            ? client.webConnection.interrupt.bind(client.webConnection)
            : client.v2.session.interrupt.bind(client.v2.session)
          const result = await interrupt(
            { sessionID, inputIDs: [...dispatched] },
            { throwOnError: true, signal: controller.signal },
          )
          controller.signal.throwIfAborted()
          if (!Array.isArray(result.data?.cancelled)) throw new Error("Server did not confirm input cancellation")
          for (const id of dispatched) runtime.recovered.delete(id)
          requests.forEach(([id, request]) => {
            if (runtime.inputs.get(id) === request) runtime.inputs.delete(id)
          })
        })(),
        expired.promise,
      ])
      runtime.interruption = pending.finally(() => {
        clearTimeout(timer)
        runtime.interruption = undefined
      })
      return runtime.interruption
    },
  }
}

/** The same prompt boundary conversion used by the existing CLI V2 command adapter. */
export function webPromptInput(
  parts: (TextPartInput | FilePartInput | AgentPartInput)[],
  system?: string,
): PromptInput {
  const text: string[] = []
  const context: string[] = system ? [system] : []
  for (const part of parts) {
    if (part.type !== "text") continue
    // V2 stores visible text and per-turn context separately.
    if (part.synthetic && part.metadata?.workspaceReference === true) {
      context.push(part.text)
      continue
    }
    text.push(part.text)
  }
  return {
    text: text.join("\n"),
    files: parts.flatMap((part) =>
      part.type === "file"
        ? [
            {
              uri: part.url,
              name: part.filename,
              source: part.source
                ? {
                    text: part.source.text.value,
                    start: part.source.text.start,
                    end: part.source.text.end,
                  }
                : undefined,
            },
          ]
        : [],
    ),
    agents: parts.flatMap((part) =>
      part.type === "agent"
        ? [
            {
              name: part.name,
              source: part.source
                ? { text: part.source.value, start: part.source.start, end: part.source.end }
                : undefined,
            },
          ]
        : [],
    ),
    execution: { interactive: true },
    ...(context.length ? { system: context.join("\n\n") } : {}),
  }
}

export async function prepareWebPrompt(
  client: StodexClient,
  parts: (TextPartInput | FilePartInput | AgentPartInput)[],
  system?: string,
): Promise<PromptInput> {
  const prompt = webPromptInput(parts, system)
  const files = parts.filter((part): part is FilePartInput => part.type === "file")
  return {
    ...prompt,
    files: await Promise.all(
      (prompt.files ?? []).map(async (attachment, index) => {
        const file = files[index]
        if (!attachment.uri.startsWith("file:")) return attachment
        const url = new URL(attachment.uri)
        const symbol = file.source?.type === "symbol" ? file.source : undefined
        const selected = url.searchParams.has("start") || !!symbol
        const start = url.searchParams.has("start")
          ? Number(url.searchParams.get("start"))
          : (symbol?.range.start.line ?? 0) + 1
        const end = url.searchParams.has("end")
          ? Number(url.searchParams.get("end"))
          : symbol
            ? Math.max(start, symbol.range.end.line + (symbol.range.end.character > 0 ? 1 : 0))
            : start
        if (selected && (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start)) {
          throw new Error(`Invalid file selection: ${attachment.name ?? attachment.uri}`)
        }
        const pathname = decodeURIComponent(url.pathname)
        const path = url.hostname ? `//${url.hostname}${pathname}` : pathname.replace(/^\/([A-Za-z]:\/)/, "$1")
        // The @ picker identifies folders by a trailing slash, without an explicit MIME type.
        if (file.mime === "application/x-directory" || path.endsWith("/")) {
          const result = await client.file.list({ path }, { throwOnError: true })
          if (!result.data) throw new Error(`Cannot read attached directory: ${path}`)
          // Match the CLI prompt expander's bounded directory listing.
          const names = result.data.slice(0, 1_000).map((entry) => entry.name)
          if (result.data.length > 1_000) names.push(`… and ${result.data.length - 1_000} more entries`)
          return {
            ...attachment,
            uri: textDataURI(names.join("\n"), "application/x-directory"),
            name: attachment.name ?? path,
          }
        }
        const result = await client.file.read({ path }, { throwOnError: true })
        if (!result.data) throw new Error(`Cannot read attached file: ${path}`)
        if (!selected) {
          // CLI --attach sends file bytes as data URIs; the Web boundary uses the existing file API.
          if (result.data.type === "binary" && result.data.encoding !== "base64") {
            throw new Error(`Cannot read attached file bytes: ${path}`)
          }
          return {
            ...attachment,
            uri:
              result.data.encoding === "base64"
                ? `data:${result.data.mimeType ?? file.mime};base64,${result.data.content}`
                : textDataURI(result.data.content, file.mime),
            name: attachment.name ?? path,
          }
        }
        if (!result.data || result.data.type !== "text") throw new Error(`Cannot read selected text: ${path}`)
        const text =
          result.data.encoding === "base64"
            ? new TextDecoder().decode(
                Uint8Array.from(atob(result.data.content), (character) => character.charCodeAt(0)),
              )
            : result.data.content
        const content = text.split(/\r?\n/).slice(start - 1, end)
        if (content.length === 0) throw new Error(`File selection is no longer available: ${path}:${start}-${end}`)
        // Explicit V2 file attachments do not interpret the legacy selection query.
        // Resolve selected text through the existing file API instead of silently sending the whole file.
        return {
          ...attachment,
          uri: textDataURI(content.map((line, offset) => `${start + offset}: ${line}`).join("\n")),
          name: path,
          description: `${symbol ? `Symbol ${symbol.name}; ` : ""}lines ${start}-${end} of ${path}`,
        }
      }),
    ),
  }
}

function textDataURI(content: string, mime = "text/plain") {
  return `data:${mime};base64,${btoa(Array.from(new TextEncoder().encode(content), (byte) => String.fromCharCode(byte)).join(""))}`
}
