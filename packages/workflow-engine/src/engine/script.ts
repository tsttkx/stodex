import { Script, createContext } from "node:vm"
import type { WorkflowMeta } from "../types.js"
import { WorkflowAbortedError } from "./errors.js"

declare const STODEX_SCRIPT_WORKER_PATH: string | undefined
declare const STODEX_PYTHON_WORKER_PATH: string | undefined

export class ScriptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ScriptError"
  }
}

export type WorkflowHooks = {
  http?: (key: string, request: unknown) => Promise<unknown>
  media?: (key: string, request: unknown) => Promise<unknown>
  agent: (prompt: string, opts?: Record<string, unknown>) => Promise<unknown>
  parallel: <T>(thunks: Array<() => Promise<T>>) => Promise<Array<T | null>>
  pipeline: <T, R>(
    items: readonly T[],
    ...stages: Array<(prev: unknown, item: T, index: number) => Promise<unknown>>
  ) => Promise<Array<R | null>>
  phase: (title: string) => void
  log: (message: string) => void
  workflow: (nameOrRef: string | { scriptPath: string }, args?: unknown) => Promise<unknown>
}

const META_RE = /export\s+const\s+meta\s*=\s*/
const SCRIPT_SYNC_TIMEOUT_MS = 1_000

export function extractMeta(source: string): {
  meta: WorkflowMeta | null
  body: string
} {
  const match = META_RE.exec(source)
  if (!match) return { meta: null, body: source }

  let i = match.index + match[0].length
  while (i < source.length && /\s/.test(source[i]!)) i++
  if (source[i] !== "{") {
    throw new ScriptError("meta must be an object literal `{ ... }`")
  }

  let depth = 0
  const start = i
  let inStr: string | null = null
  for (; i < source.length; i++) {
    const ch = source[i]!
    if (inStr) {
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch
      continue
    }
    if (ch === "{") depth++
    if (ch !== "}") continue
    depth--
    if (depth === 0) {
      i++
      break
    }
  }
  if (depth !== 0) throw new ScriptError("meta literal braces are not closed")

  const literal = source.slice(start, i)
  const context = createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  })
  let metaObj: unknown
  try {
    const serialized = new Script(
      `JSON.stringify((${literal}), (key, value) => {
        if (key && (value === undefined || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint")) {
          throw new Error("meta contains a non-literal value")
        }
        return value
      })`,
    ).runInContext(context, { timeout: 100 })
    if (typeof serialized !== "string") throw new Error("meta is not serializable")
    metaObj = JSON.parse(serialized)
  } catch (error) {
    throw new ScriptError(
      `meta must be a plain literal (no variable/function calls/interpolation): ${errorMessage(error)}`,
    )
  }
  const meta = validateMeta(metaObj)
  const body = source.slice(0, match.index) + source.slice(i).replace(/^[ \t]*;[ \t]*\n/, "\n")
  return { meta, body }
}

function validateMeta(value: unknown): WorkflowMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ScriptError("meta must be an object")
  }
  const record = value as Record<string, unknown>
  if (typeof record.name !== "string" || typeof record.description !== "string") {
    throw new ScriptError('meta must include string name and description. Use export const meta = { name: "my-workflow", description: "What this workflow does" }; the outer tool description does not fill meta.description.')
  }
  return record as WorkflowMeta
}

export type ParsedScript = {
  meta: WorkflowMeta | null
  execute: (hooks: WorkflowHooks, args: unknown, budget: unknown, signal?: AbortSignal) => Promise<unknown>
}

function assertScriptBody(body: string): void {
  if (/^\s*import\b/m.test(body)) {
    throw new ScriptError(
      "workflow scripts are isolated function bodies, not ESM modules; import is not supported. " +
        "agent / parallel / pipeline / phase / log / workflow / args / budget are injected — use them directly.",
    )
  }
  if (/\bimport\s*\(/m.test(body)) {
    throw new ScriptError(
      "dynamic import(...) is forbidden in workflow scripts. External capabilities must be used through an Agent tool permission boundary.",
    )
  }
  if (/^\s*export\b/m.test(body)) {
    throw new ScriptError(
      "workflow scripts allow only one export const meta = {...} (already extracted by the engine). " +
        "Remove other export / export default statements; use top-level return for the result.",
    )
  }
}

export function parseScript(source: string): ParsedScript {
  const { meta, body } = extractMeta(source)
  assertScriptBody(body)
  try {
    new Script(userFunctionSource(body)).runInContext(
      createContext(Object.create(null), {
        codeGeneration: { strings: false, wasm: false },
      }),
      { timeout: 100 },
    )
  } catch (error) {
    throw new ScriptError(`Script syntax error: ${errorMessage(error)}`)
  }
  return {
    meta,
    execute: (hooks, args, budget, signal) => executeIsolated(body, hooks, args, budget, signal),
  }
}

type WorkerHook = "agent" | "phase" | "log" | "workflow" | "http" | "media" | "python" | "delay"

type WorkerRequest =
  | { type: "hook"; id: number; hook: WorkerHook; args: unknown[] }
  | { type: "notify"; hook: "phase" | "log"; args: unknown[] }
  | { type: "done"; value: unknown }
  | { type: "error"; name: string; message: string }

function executeIsolated(body: string, hooks: WorkflowHooks, args: unknown, budget: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(new WorkflowAbortedError())
  return new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(workerURL(), { type: "module" })
    let settled = false
    const lifetime = new AbortController()
    let pythonCalls = 0
    let waits = 0
    const pending = new Set<Promise<unknown>>()
    const finish = (result: { value: unknown } | { error: unknown }) => {
      if (settled) return
      settled = true
      lifetime.abort()
      signal?.removeEventListener("abort", abort)
      void worker.terminate()
      if ("error" in result) {
        reject(result.error)
        return
      }
      resolve(result.value)
    }
    const abort = () => finish({ error: new WorkflowAbortedError() })
    if (!signal?.aborted) signal?.addEventListener("abort", abort, { once: true })

    worker.onerror = (event) =>
      finish({
        error:
          "error" in event && event.error
            ? event.error
            : new ScriptError(event.message || "Workflow script worker failed"),
      })
    worker.onmessage = (event: MessageEvent<WorkerRequest>) => {
      if (settled) return
      const message = event.data
      if (message.type === "done") {
        // A returned script may have launched hooks without awaiting them.
        // Keep the worker and cancellation listener alive until its children settle.
        void Promise.all([...pending]).then(
          () => finish({ value: message.value }),
          (error) => finish({ error }),
        )
        return
      }
      if (message.type === "error") {
        const error = new ScriptError(message.message)
        error.name = message.name
        finish({ error })
        return
      }
      if (message.type === "notify") {
        if (message.hook === "phase") hooks.phase(String(message.args[0] ?? ""))
        if (message.hook === "log") hooks.log(String(message.args[0] ?? ""))
        return
      }
      const operation = message.hook === "delay" ? boundedDelay(message.args[0], ++waits, pending.size, lifetime.signal) :
        message.hook !== "python" ? callHook(hooks, message.hook, message.args) :
        ++pythonCalls > 2048 || pending.size >= 64 ? Promise.reject(new ScriptError("Python node execution limit exceeded")) :
        runPython(message.args, lifetime.signal)
      pending.add(operation)
      void operation.then(
        (value) => {
          pending.delete(operation)
          if (settled) return
          worker.postMessage({
            type: "hook_result",
            id: message.id,
            value,
            budget: budgetSnapshot(budget),
          })
        },
        (error) => {
          pending.delete(operation)
          if (settled) return
          if (error instanceof WorkflowAbortedError) {
            finish({ error })
            return
          }
          worker.postMessage({
            type: "hook_error",
            id: message.id,
            name: error instanceof Error ? error.name : "Error",
            message: errorMessage(error),
            budget: budgetSnapshot(budget),
          })
        },
      )
    }
    worker.postMessage({
      type: "execute",
      body,
      args: args === undefined ? undefined : JSON.stringify(args),
      budget: budgetSnapshot(budget),
      syncTimeoutMs: SCRIPT_SYNC_TIMEOUT_MS,
    })
  })
}

let activeInterpreters = 0
const validatedPython = new Map<string, Promise<unknown>>()

/** Parse source in the same isolated interpreter used by Code nodes, without executing it. */
export async function validatePythonNode(source: string) {
  const cached = validatedPython.get(source)
  if (cached) return void await cached
  const pending = runPython([source, "{}", "python3-validate"], new AbortController().signal)
  validatedPython.set(source, pending)
  if (validatedPython.size > 64) validatedPython.delete(validatedPython.keys().next().value!)
  await pending.catch(error => { validatedPython.delete(source); throw error })
}

async function runPython(args: unknown[], signal: AbortSignal) {
  const [source, inputs, language] = args
  if (typeof source !== "string" || source.length > 20_000 || typeof inputs !== "string" || inputs.length > 256_000 ||
    (language !== "python3" && language !== "jinja2" && language !== "python3-validate")) throw new ScriptError("Invalid Python node input")
  while (activeInterpreters >= 4 && !signal.aborted) await Bun.sleep(25)
  if (signal.aborted) throw new WorkflowAbortedError()
  const target = typeof STODEX_PYTHON_WORKER_PATH === "string" ? STODEX_PYTHON_WORKER_PATH :
    new URL(import.meta.url.endsWith(".ts") ? "./python-worker.ts" : "./python-worker.js", import.meta.url)
  const worker = new Worker(target, { type: "module" })
  activeInterpreters++
  const pending = Promise.withResolvers<unknown>()
  const abort = () => pending.reject(new WorkflowAbortedError())
  let deadline = setTimeout(() => pending.reject(new ScriptError("Python initialization timed out")), 30_000)
  try {
    signal.addEventListener("abort", abort, { once: true })
    worker.onmessage = (event: MessageEvent<{ ready?: boolean; result?: unknown; error?: string }>) => {
      if (event.data.ready) {
        clearTimeout(deadline)
        deadline = setTimeout(() => pending.reject(new ScriptError("Python execution timed out")), 8_000)
        return
      }
      if (event.data.error) pending.reject(new ScriptError(event.data.error))
      else pending.resolve(event.data.result)
    }
    worker.onerror = event => pending.reject(new ScriptError(event.message || "Python worker failed"))
    worker.postMessage({ source, inputs, language })
    return await pending.promise
  } finally {
    clearTimeout(deadline)
    signal.removeEventListener("abort", abort)
    worker.terminate()
    activeInterpreters--
  }
}

async function boundedDelay(ms: unknown, count: number, pending: number, signal: AbortSignal) {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > 5000 || count > 2048 || pending >= 64)
    throw new ScriptError("Invalid workflow retry interval or retry limit exceeded")
  const { setTimeout } = await import("node:timers/promises")
  await setTimeout(ms, undefined, { signal })
}

function callHook(hooks: WorkflowHooks, hook: WorkerHook, args: unknown[]) {
  if (hook === "media") {
    if (!hooks.media || typeof args[0] !== "string")
      return Promise.reject(new ScriptError("Media generation requires a configured visual media node"))
    return hooks.media(args[0], args[1])
  }
  if (hook === "http") {
    if (!hooks.http || typeof args[0] !== "string")
      return Promise.reject(new ScriptError("HTTP requests require a configured visual HTTP node"))
    return hooks.http(args[0], args[1])
  }
  if (hook === "agent") {
    const prompt = args[0]
    const options = args[1]
    if (typeof prompt !== "string") {
      return Promise.reject(new ScriptError("agent() requires a string prompt as its first argument. Use agent(prompt, { agentType: 'general', label: 'Task' }); agent({ prompt, ... }) is not supported."))
    }
    if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options))) {
      return Promise.reject(
        new ScriptError(
          "agent() options must be an object. Use agent(prompt, { agentType: 'general' }); agent(agentType, prompt) is not supported",
        ),
      )
    }
    return hooks.agent(prompt, options as Record<string, unknown> | undefined)
  }
  if (hook === "workflow") {
    const reference = args[0]
    if (typeof reference === "string") return hooks.workflow(reference, args[1])
    if (
      typeof reference === "object" &&
      reference !== null &&
      "scriptPath" in reference &&
      typeof reference.scriptPath === "string"
    ) {
      return hooks.workflow({ scriptPath: reference.scriptPath }, args[1])
    }
    return Promise.reject(new ScriptError("workflow() requires a name or scriptPath"))
  }
  if (hook === "phase") hooks.phase(String(args[0] ?? ""))
  if (hook === "log") hooks.log(String(args[0] ?? ""))
  return Promise.resolve(undefined)
}

function budgetSnapshot(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return { total: null, spent: 0, remaining: null }
  }
  const spent = Reflect.get(value, "spent")
  const remaining = Reflect.get(value, "remaining")
  return {
    total: typeof Reflect.get(value, "total") === "number" ? Reflect.get(value, "total") : null,
    spent: typeof spent === "function" ? Number(Reflect.apply(spent, value, [])) : 0,
    remaining: typeof remaining === "function" ? Number(Reflect.apply(remaining, value, [])) : null,
  }
}

function workerURL() {
  // Native Bun workers use their embedded entry key; Windows virtual file URLs cannot resolve it.
  if (typeof STODEX_SCRIPT_WORKER_PATH === "string") return STODEX_SCRIPT_WORKER_PATH
  return new URL(import.meta.url.endsWith(".ts") ? "./script-worker.ts" : "./script-worker.js", import.meta.url)
}

export function userFunctionSource(body: string) {
  return `(async function(agent, parallel, pipeline, phase, log, workflow, args, budget, Date, Math, __stodexVisualCode, __stodexVisualHttp, __stodexVisualDelay, __stodexVisualMedia) {\n${body}\n})`
}

function errorMessage(error: unknown) {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}
