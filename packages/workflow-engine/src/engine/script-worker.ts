import { Script, createContext } from "node:vm"
import { MAX_ITEMS_PER_CALL } from "../constants.js"
import { userFunctionSource } from "./script.js"

type BudgetSnapshot = {
  total: number | null
  spent: number
  remaining: number | null
}

type ExecuteMessage = {
  type: "execute"
  body: string
  args?: string
  budget: BudgetSnapshot
  syncTimeoutMs: number
}

type HookResultMessage = {
  type: "hook_result"
  id: number
  value: unknown
  budget: BudgetSnapshot
}

type HookErrorMessage = {
  type: "hook_error"
  id: number
  name: string
  message: string
  budget: BudgetSnapshot
}

type ParentMessage = ExecuteMessage | HookResultMessage | HookErrorMessage

type Pending = {
  resolve: (value: { value: unknown; budget: BudgetSnapshot }) => void
  reject: (error: Error) => void
}

type WorkerScope = {
  onmessage: ((event: MessageEvent<ParentMessage>) => void) | null
  postMessage: (message: unknown) => void
}

const scope = globalThis as unknown as WorkerScope
const pending = new Map<number, Pending>()
let requestID = 0

scope.onmessage = (event: MessageEvent<ParentMessage>) => {
  const message = event.data
  if (message.type === "hook_result") {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    entry.resolve({ value: message.value, budget: message.budget })
    return
  }
  if (message.type === "hook_error") {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    const error = new Error(message.message)
    error.name = message.name
    entry.reject(error)
    return
  }
  void execute(message)
}

async function execute(message: ExecuteMessage) {
  try {
    const sandbox = Object.assign(Object.create(null), {
      process: undefined,
      Bun: undefined,
      fetch: undefined,
      WebSocket: undefined,
      require: undefined,
      module: undefined,
      exports: undefined,
      Buffer: undefined,
      Function: undefined,
      eval: undefined,
      WebAssembly: undefined,
    })
    const context = createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    })
    const call = harden(callHost)
    const notify = harden((hook: "phase" | "log", args: unknown[]) => {
      scope.postMessage({ type: "notify", hook, args })
    })
    Reflect.set(context, "__workflowUser", new Script(userFunctionSource(message.body)).runInContext(context))
    Reflect.set(context, "__workflowHost", Object.freeze(Object.assign(Object.create(null), {
      call, notify, code: harden(runCode),
    })))
    Reflect.set(context, "__workflowArgs", message.args)
    Reflect.set(context, "__workflowBudget", message.budget)
    Reflect.set(context, "__workflowMaxItems", MAX_ITEMS_PER_CALL)
    new Script(SETUP_SOURCE).runInContext(context, {
      timeout: message.syncTimeoutMs,
    })
    const result = new Script(
      "const run = globalThis.__workflowRun; delete globalThis.__workflowRun; run()",
    ).runInContext(context, { timeout: message.syncTimeoutMs })
    scope.postMessage({ type: "done", value: await result })
  } catch (error) {
    scope.postMessage({
      type: "error",
      name: errorName(error),
      message: errorMessage(error),
    })
  }
}

// Code nodes receive a JSON copy in their own context with no workflow hooks.
// The worker can also be terminated with its owning run.
function runCode(source: string, input: string): string {
  try {
    if (source.length > 20_000 || input.length > 256_000) throw new Error("Code node exceeds its input limit")
    const context = createContext(Object.assign(Object.create(null), { input }), {
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: "afterEvaluate",
    })
    const output = new Script(
      `(() => {
        const serialize = JSON.stringify.bind(JSON)
        const args = JSON.parse(input)
        Object.defineProperty(Math, "random", { value: undefined })
        Object.defineProperty(globalThis, "Date", { value: undefined })
        const result = (function(inputs) { "use strict";\n${source}\n})(args)
        if (result === undefined || (typeof result === "object" && result !== null && typeof result.then === "function"))
          throw new Error("Return a synchronous JSON value from the code node")
        return serialize(result, (key, value) => {
          if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint" || value === undefined)
            throw new Error("Code node output must be JSON")
          return value
        })
      })()`,
    ).runInContext(context, { timeout: 250 })
    if (typeof output !== "string" || output.length > 256_000) throw new Error("Code node output exceeds its limit")
    return `{"value":${output}}`
  } catch (error) {
    return JSON.stringify({ error: errorMessage(error) })
  }
}

function callHost(hook: "agent" | "workflow" | "http" | "media" | "python" | "delay", args: unknown[]) {
  const id = requestID++
  return new Promise<{ value: unknown; budget: BudgetSnapshot }>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    scope.postMessage({ type: "hook", id, hook, args })
  })
}

function harden<T extends (...args: never[]) => unknown>(fn: T) {
  Object.setPrototypeOf(fn, null)
  return Object.freeze(fn)
}

function errorName(error: unknown) {
  if (typeof error === "object" && error !== null && "name" in error && typeof error.name === "string") {
    return error.name
  }
  return "ScriptError"
}

function errorMessage(error: unknown) {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

const SETUP_SOURCE = `
globalThis.__workflowRun = ((user, host, rawArgs, initialBudget, maxItems) => {
  const NativeDate = Date
  const NativeMath = Math
  const ContextError = Error
  const parse = JSON.parse.bind(JSON)
  const stringify = JSON.stringify.bind(JSON)
  const clone = (value) => value === undefined ? undefined : parse(stringify(value))
  const state = {
    total: initialBudget.total,
    spent: initialBudget.spent,
    remaining: initialBudget.remaining,
  }
  const updateBudget = (next) => {
    state.total = next.total
    state.spent = next.spent
    state.remaining = next.remaining
  }
  const invoke = async (hook, values) => {
    try {
      const response = await host.call(hook, clone(values))
      updateBudget(response.budget)
      return clone(response.value)
    } catch (error) {
      throw new ContextError(error && typeof error.message === "string" ? error.message : String(error))
    }
  }
  const agent = Object.freeze(async (prompt, options) => {
    if (typeof prompt !== "string") {
      throw new ContextError("agent() requires a string prompt as its first argument. Use agent(prompt, { agentType: 'general', label: 'Task' }); agent({ prompt, ... }) is not supported.")
    }
    if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options))) {
      throw new ContextError(
        "agent() options must be an object. Use agent(prompt, { agentType: 'general' }); agent(agentType, prompt) is not supported"
      )
    }
    return invoke("agent", options === undefined ? [prompt] : [prompt, options])
  })
  const workflow = Object.freeze(async (reference, args) => invoke("workflow", [reference, args]))
  const http = Object.freeze(async (key, request) => invoke("http", [key, request]))
  const media = Object.freeze(async (key, request) => invoke("media", [key, request]))
  const delay = Object.freeze(async ms => invoke("delay", [ms]))
  const phase = Object.freeze((title) => { host.notify("phase", [String(title)]) })
  const log = Object.freeze((message) => { host.notify("log", [String(message)]) })
  const parallel = Object.freeze(async (thunks) => {
    if (!Array.isArray(thunks)) throw new ContextError("parallel requires an array")
    if (thunks.length > maxItems) throw new ContextError("parallel exceeds the per-call items cap (" + maxItems + ")")
    return Promise.all(thunks.map(async (thunk) => {
      try { return await thunk() } catch { return null }
    }))
  })
  const pipeline = Object.freeze(async (items, ...stages) => {
    if (!Array.isArray(items)) throw new ContextError("pipeline requires an array")
    if (items.length > maxItems) throw new ContextError("pipeline exceeds the per-call items cap (" + maxItems + ")")
    return Promise.all(items.map(async (item, index) => {
      try {
        let previous = item
        for (const stage of stages) previous = await stage(previous, item, index)
        return previous
      } catch { return null }
    }))
  })
  const budget = Object.freeze(Object.assign(Object.create(null), {
    total: state.total,
    spent: () => state.spent,
    remaining: () => state.remaining === null ? Infinity : state.remaining,
  }))
  function SafeDate(...values) {
    if (values.length === 0) throw new ContextError("Date.now()/new Date() is not available in workflow scripts (would break resume determinism). Pass timestamps via args.")
    return new NativeDate(...values)
  }
  SafeDate.now = () => { throw new ContextError("Date.now() is not available in workflow scripts (would break resume determinism). Pass timestamps via args.") }
  SafeDate.parse = NativeDate.parse
  SafeDate.UTC = NativeDate.UTC
  SafeDate.prototype = NativeDate.prototype
  Object.defineProperty(NativeDate.prototype, "constructor", {
    value: SafeDate, writable: false, configurable: false,
  })
  Object.freeze(SafeDate)
  const SafeMath = Object.create(null)
  for (const property of Object.getOwnPropertyNames(NativeMath)) {
    SafeMath[property] = property === "random"
      ? () => { throw new ContextError("Math.random() is not available in workflow scripts (would break resume determinism). Pass a seed via args.") }
      : NativeMath[property]
  }
  Object.freeze(SafeMath)
  Object.defineProperties(globalThis, {
    Date: { value: SafeDate, writable: false, configurable: false },
    Math: { value: SafeMath, writable: false, configurable: false },
  })
  const args = rawArgs === undefined ? undefined : parse(rawArgs)
  const code = Object.freeze((source, inputs, language) => {
    if (typeof source !== "string") throw new ContextError("Code node source must be text")
    if (language === "python3" || language === "jinja2") return invoke("python", [source, stringify(inputs), language])
    const response = parse(host.code(source, stringify(inputs)))
    if (response.error !== undefined) throw new ContextError(response.error)
    return response.value
  })
  return () => user(agent, parallel, pipeline, phase, log, workflow, args, budget, SafeDate, SafeMath, code, http, delay, media)
})(globalThis.__workflowUser, globalThis.__workflowHost, globalThis.__workflowArgs, globalThis.__workflowBudget, globalThis.__workflowMaxItems)
delete globalThis.__workflowUser
delete globalThis.__workflowHost
delete globalThis.__workflowArgs
delete globalThis.__workflowBudget
delete globalThis.__workflowMaxItems
`
