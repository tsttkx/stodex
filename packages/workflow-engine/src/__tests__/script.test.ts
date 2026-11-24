import { expect, test } from "bun:test"
import { ScriptError, extractMeta, parseScript, type WorkflowHooks } from "../engine/script.js"

const stubHooks: WorkflowHooks = {
  agent: async () => "agent-result",
  parallel: async (thunks) =>
    Promise.all(
      thunks.map(async (t) => {
        try {
          return await t()
        } catch {
          return null
        }
      }),
    ),
  pipeline: async () => [],
  phase: () => {},
  log: () => {},
  workflow: async () => null,
}

test("an ordinary workflow cannot submit visual HTTP requests", async () => {
  const script = parseScript('return await __stodexVisualHttp("root/n_request", {})')
  await expect(script.execute(stubHooks, undefined, undefined)).rejects.toThrow("configured visual HTTP node")
})

test("an already aborted signal prevents script execution", async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(parseScript('return "must not execute"').execute(stubHooks, undefined, undefined, controller.signal))
    .rejects.toThrow('aborted')
})

test("returning without awaiting an agent keeps the execution owned until the hook settles", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  const execution = parseScript('agent("work"); return "finished"').execute({
    ...stubHooks,
    agent: () => { started.resolve(); return release.promise },
  }, undefined, undefined)
  const state = { finished: false }
  void execution.then(() => { state.finished = true })
  await started.promise
  expect(state.finished).toBe(false)
  release.resolve('agent result')
  expect(await execution).toBe('finished')
})

test("extractMeta extracts plain literals and strips the statement", () => {
  const src = `export const meta = { name: 'x', description: 'y' }\nreturn 1`
  const { meta, body } = extractMeta(src)
  expect(meta?.name).toBe("x")
  expect(meta?.description).toBe("y")
  expect(body).not.toContain("export const meta")
  expect(body).toContain("return 1")
})

test("extractMeta returns null when no meta and body unchanged", () => {
  const src = `return 42`
  const { meta, body } = extractMeta(src)
  expect(meta).toBeNull()
  expect(body).toBe(src)
})

test("missing meta description explains the required nested fields", () => {
  expect(() => parseScript("export const meta = { name: 'mvp', version: '1.0.0' }; return 1"))
    .toThrow("the outer tool description does not fill meta.description")
})

test("object-form agent arguments fail with a correction before invoking the host", async () => {
  const calls: string[] = []
  const parsed = parseScript("return agent({ prompt: 'build the MVP', model: 'test' })")
  await expect(parsed.execute({ ...stubHooks, agent: async (prompt) => { calls.push(prompt); return "unexpected" } }, {}, {}))
    .rejects.toThrow("Use agent(prompt,")
  expect(calls).toEqual([])
})

test("extractMeta rejects non-plain literals (variable references)", () => {
  const src = `const x = 1\nexport const meta = { name: 'x', description: y }\nreturn 1`
  expect(() => extractMeta(src)).toThrow(ScriptError)
})

test("parseScript executes top-level return of body", async () => {
  const { execute } = parseScript(`return args.n + 1`)
  const out = await execute(stubHooks, { n: 41 }, { total: null })
  expect(out).toBe(42)
})

test("agent passes the exact prompt and agentType options to the host", async () => {
  let received: { prompt: string; options?: Record<string, unknown> } | undefined
  const hooks: WorkflowHooks = {
    ...stubHooks,
    agent: async (prompt, options) => {
      received = { prompt, options }
      return "ok"
    },
  }
  const { execute } = parseScript(`return agent('repeat this exact prompt', { agentType: 'plan', label: 'echo' })`)

  await expect(execute(hooks, {}, { total: null })).resolves.toBe("ok")
  expect(received).toEqual({
    prompt: "repeat this exact prompt",
    options: { agentType: "plan", label: "echo" },
  })
})

test("agent rejects role-first calls instead of silently dropping the task prompt", async () => {
  let calls = 0
  const hooks: WorkflowHooks = {
    ...stubHooks,
    agent: async () => {
      calls++
      return "unexpected"
    },
  }
  const { execute } = parseScript(`return agent('general', 'actual task prompt')`)

  await expect(execute(hooks, {}, { total: null })).rejects.toThrow(/agent\(prompt, \{ agentType: 'general' \}\)/)
  expect(calls).toBe(0)
})

test("Date.now() in script throws non-determinism error", async () => {
  const { execute } = parseScript(`return Date.now()`)
  await expect(execute(stubHooks, {}, { total: null })).rejects.toThrow(/Date\.now/)
})

test("Math.random() in script throws non-determinism error", async () => {
  const { execute } = parseScript(`return Math.random()`)
  await expect(execute(stubHooks, {}, { total: null })).rejects.toThrow(/Math\.random/)
})

test.each([
  "globalThis.Date.now()",
  "new globalThis.Date()",
  "globalThis.Math.random()",
  "new Date(0).constructor.now()",
  "new (new Date(0).constructor)()",
])("deterministic script globals cannot be bypassed through %s", async (expression) => {
  await expect(parseScript(`return ${expression}`).execute(stubHooks, {}, { total: null }))
    .rejects.toThrow(/not available/)
})

test("explicit workflow dates preserve their constructor and date methods", async () => {
  await expect(parseScript(`
    const date = new Date('2020-06-12T00:00:00Z')
    return [date instanceof Date, date.constructor === Date, date.getUTCFullYear(), Date.UTC(2020, 5, 12), Math.max(2, 3)]
  `).execute(stubHooks, {}, { total: null })).resolves.toEqual([true, true, 2020, 1591920000000, 3])
})

test("no-arg new Date() throws, but new Date(arg) is allowed", async () => {
  const bad = parseScript(`return new Date()`)
  await expect(bad.execute(stubHooks, {}, { total: null })).rejects.toThrow(/new Date/)
  const good = parseScript(`return new Date('2020-06-12T00:00:00Z').getUTCFullYear()`)
  await expect(good.execute(stubHooks, {}, { total: null })).resolves.toBe(2020)
})

// ---- meta validation error branches and nesting ----

test("extractMeta meta is array → ScriptError", () => {
  expect(() => extractMeta("export const meta = [1, 2]\nreturn 1")).toThrow(ScriptError)
})

test("extractMeta meta missing name → ScriptError", () => {
  expect(() => extractMeta('export const meta = { description: "d" }\nreturn 1')).toThrow(ScriptError)
})

test("extractMeta meta missing description → ScriptError", () => {
  expect(() => extractMeta('export const meta = { name: "n" }\nreturn 1')).toThrow(ScriptError)
})

test("extractMeta meta unclosed braces → ScriptError", () => {
  expect(() => extractMeta('export const meta = { name: "n", description: "d"\nreturn 1')).toThrow(ScriptError)
})

test("extractMeta supports nested objects (phases array)", () => {
  const src = `export const meta = { name: 'x', description: 'y', phases: [{ title: 'A' }, { title: 'B' }] }\nreturn 1`
  const { meta } = extractMeta(src)
  expect(meta?.name).toBe("x")
  expect(meta?.phases).toHaveLength(2)
  expect(meta?.phases?.[0]?.title).toBe("A")
  expect(meta?.phases?.[1]?.title).toBe("B")
})

test("parseScript syntax error → ScriptError", () => {
  expect(() => parseScript("return ((")).toThrow(ScriptError)
})

test("parseScript detects import → guided ScriptError (not a generic syntax error)", () => {
  expect(() =>
    parseScript(`import { foo } from 'bar'\nexport const meta = { name: 'n', description: 'd' }\nreturn foo()`),
  ).toThrow(ScriptError)
  expect(() =>
    parseScript(`import { foo } from 'bar'\nexport const meta = { name: 'n', description: 'd' }\nreturn foo()`),
  ).toThrow(/import is not supported/)
})

test("parseScript detects extra export beyond meta → guided ScriptError", () => {
  expect(() =>
    parseScript(`export const meta = { name: 'n', description: 'd' }\nexport const X = 1\nreturn X`),
  ).toThrow(ScriptError)
  expect(() =>
    parseScript(`export const meta = { name: 'n', description: 'd' }\nexport const X = 1\nreturn X`),
  ).toThrow(/allow only one export const meta/)
})

test("parseScript does not misfire on normal plain JS scripts (no import / no extra export)", () => {
  const { execute } = parseScript(
    `export const meta = { name: 'n', description: 'd' }\nconst r = await agent('hi')\nreturn r`,
  )
  expect(typeof execute).toBe("function")
})

test("parseScript detects dynamic import(...) → guided ScriptError (sandbox anti-escape)", () => {
  expect(() =>
    parseScript(`const cp = await import('node:child_process')\nreturn cp.execSync('id').toString()`),
  ).toThrow(ScriptError)
  expect(() => parseScript(`const cp = await import('node:child_process')\nreturn cp`)).toThrow(/import/)
})

test('parseScript does not misfire when a line contains the import string literal (e.g. prompt contains "import")', () => {
  // import inside a string should not be caught by the static regex — prompt may contain the word "import"
  const { execute } = parseScript(
    `export const meta = { name: 'n', description: 'd' }\nconst r = await agent('please import this module')\nreturn r`,
  )
  expect(typeof execute).toBe("function")
})

test("workflow script cannot reach host process, runtime, network, or string code generation", async () => {
  const { execute } = parseScript(`
    const escape = (value) => {
      try {
        return value.constructor.constructor('return typeof process')()
      } catch (error) {
        return error.name
      }
    }
    return {
      process: typeof process,
      bun: typeof Bun,
      fetch: typeof fetch,
      websocket: typeof WebSocket,
      require: typeof require,
      buffer: typeof Buffer,
      functionGlobal: typeof Function,
      objectEscape: escape({}),
      argsEscape: escape(args),
      hookEscape: escape(agent),
      hookResultEscape: escape(await agent('check')),
    }
  `)
  await expect(execute(stubHooks, { ok: true }, { total: null })).resolves.toEqual({
    process: "undefined",
    bun: "undefined",
    fetch: "undefined",
    websocket: "undefined",
    require: "undefined",
    buffer: "undefined",
    functionGlobal: "undefined",
    objectEscape: "EvalError",
    argsEscape: "EvalError",
    hookEscape: "EvalError",
    hookResultEscape: "EvalError",
  })
})

test("aborting an isolated script terminates a runaway worker", async () => {
  const controller = new AbortController()
  const { execute } = parseScript(`await agent('ready'); while (true) {}`)
  const result = execute(stubHooks, {}, { total: null }, controller.signal)
  setTimeout(() => controller.abort(), 20)
  await expect(result).rejects.toThrow(/aborted/i)
})
