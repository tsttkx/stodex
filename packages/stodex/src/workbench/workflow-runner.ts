import type { Workbench } from "@stodex-ai/schema/workbench"

export type WorkflowPlan = Record<string, readonly string[][]>

type Outcome = { value: unknown; branch?: string }
type Context = { task: unknown; values: Record<string, unknown>; vars: Record<string, unknown> }

// compileWorkflow serializes this function into an isolated Dynamic Workflow.
// Keep its dependencies inside the function or pass them explicitly.
export async function executeGraph(
  graph: Workbench.Workflow,
  plan: WorkflowPlan,
  host: {
    input: unknown
    agent: (prompt: string, options: Record<string, unknown>) => Promise<unknown>
    code: (source: string, inputs: Record<string, unknown>, language?: string) => unknown
    http: (key: string, request: Workbench.HttpRequest) => Promise<unknown>
    media?: (key: string, request: Record<string, unknown>) => Promise<unknown>
    phase: (name: string) => void
    delay: (ms: number) => Promise<void>
    log: (message: string) => void
  },
  single = false,
) {
  let steps = 0
  const text = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value) ?? ""
  const get = (value: unknown, key: string) =>
    typeof value === "object" && value !== null && Object.hasOwn(value, key)
      ? (value as Record<string, unknown>)[key]
      : typeof value === "string" && key === "text" ? value : undefined
  const read = (context: Context, reference = "task") => {
    const [root, ...path] = reference.split(".")
    const value =
      root === "task" ? context.task :
      root === "env" ? graph.environment :
      root === "vars" ? context.vars :
      get(context.values, root)
    return path.reduce(get, value)
  }
  const render = (template: string, context: Context, bindings: Record<string, unknown> = {}, check?: (key: string, value: unknown) => void) =>
    template.replace(/\{\{\s*#?([\w.-]+)#?\s*\}\}/g, (_, key: string) => {
      const value = Object.hasOwn(bindings, key) ? bindings[key] : read(context, key)
      check?.(key, value)
      return text(value)
    })
  const bindings = (context: Context, references?: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(references ?? {}).map(([key, path]) => [key, read(context, path)]))
  const optionalText = new Set([graph, ...Object.values(graph.scopes ?? {})].flatMap(canvas =>
    canvas.nodes.filter(node => node.kind === "start").flatMap(node => (node.config?.fields ?? [])
      .filter(field => !field.required && (field.widget === "text" || field.widget === "paragraph"))
      .map(field => node.id + "." + field.name))))
  const compare = (input: unknown, rule: Workbench.Rule) => {
    const value = rule.value
    const empty = input === undefined || input === null || input === "" ||
      (Array.isArray(input) && input.length === 0) ||
      (typeof input === "object" && input !== null && Object.keys(input).length === 0)
    const contains = typeof input === "string" && typeof value === "string"
      ? input.includes(value)
      : Array.isArray(input) && input.some((item) => JSON.stringify(item) === JSON.stringify(value))
    switch (rule.operator) {
      case "exists": return input !== undefined
      case "not-exists": return input === undefined
      case "is-null": return input === null
      case "not-null": return input !== null && input !== undefined
      case "in":
      case "not-in": {
        if (!Array.isArray(value)) return false
        const included = value.some((item) => JSON.stringify(item) === JSON.stringify(input))
        return rule.operator === "in" ? included : !included
      }
      case "all-of": return Array.isArray(input) && Array.isArray(value) &&
        value.every((expected) => input.some((item) => JSON.stringify(item) === JSON.stringify(expected)))
      case "empty": return empty
      case "not-empty": return !empty
      case "equals": return JSON.stringify(input) === JSON.stringify(value)
      case "not-equals": return JSON.stringify(input) !== JSON.stringify(value)
      case "contains": return contains
      case "not-contains": return !contains
      case "starts-with": return typeof input === "string" && typeof value === "string" && input.startsWith(value)
      case "ends-with": return typeof input === "string" && typeof value === "string" && input.endsWith(value)
      default: {
        if (typeof input !== "number" || typeof value !== "number") return false
        if (rule.operator === "gt") return input > value
        if (rule.operator === "gte") return input >= value
        if (rule.operator === "lt") return input < value
        return input <= value
      }
    }
  }
  const choose = (branch: Workbench.Branch, context: Context) => {
    const matches = (rule: Workbench.Rule) => compare(read(context, rule.input), rule)
    return branch.match === "all" ? branch.rules.every(matches) : branch.rules.some(matches)
  }
  const fieldType = (value: unknown) => Array.isArray(value) ? "array" : value === null ? "null" : typeof value
  const fields = (value: unknown, schema: readonly Workbench.Field[], label: "Input" | "Output" = "Input") => {
    if (fieldType(value) !== "object") throw new Error(label + " must be an object")
    const data = value as Record<string, unknown>
    const defaults = label === "Input" ? schema.flatMap((field) =>
      get(data, field.name) === undefined && field.default !== undefined ? [[field.name, field.default]] : [],
    ) : []
    const resolved = defaults.length ? { ...data, ...Object.fromEntries(defaults) } : data
    for (const field of schema) {
      const actual = get(resolved, field.name)
      if (actual === undefined && !field.required) continue
      const media = field.type === "image" || field.type === "video" || field.type === "audio"
      if (media ? !isMedia(actual, field.type) : fieldType(actual) !== field.type)
        throw new Error(`${label} "${field.name}" must be ${field.type}`)
      if (field.maxLength !== undefined && typeof actual === "string" && actual.length > field.maxLength)
        throw new Error(`${field.name} exceeds its limit of ${field.maxLength} characters`)
      if (field.widget === "select" && (typeof actual !== "string" || !field.options?.includes(actual)))
        throw new Error(`${field.name} must be one of the configured options`)
    }
    return resolved
  }
  function isMedia(value: unknown, kind: "image" | "video" | "audio") {
    const mime = get(value, "mime")
    return get(value, "kind") === kind && typeof mime === "string" && mime.startsWith(kind + "/") &&
      typeof get(value, "path") === "string" && !!get(value, "path") && typeof get(value, "name") === "string"
  }
  const outputSchema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
    type: "object", properties, required, additionalProperties: false,
  })
  // Keep every invocation identifiable even when a large payload only fits as a preview.
  let remaining = 4 * 1024 * 1024
  const snapshot = (value: unknown, key: "input" | "output") => {
    if (value === undefined) return {}
    try {
      const json = JSON.stringify(value, (name, entry) =>
        /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|password|access_token|refresh_token)$/i.test(name)
          ? "[redacted]" : entry, 2)
      if (json === undefined) return {}
      const content = json.slice(0, Math.min(131_072, remaining))
      remaining -= content.length
      return { [key]: content, [key + "Size"]: json.length }
    } catch {
      return {}
    }
  }
  const trace = (scope: string, address: string, node: Workbench.Node, status: string, data = {}) =>
    host.log("studio-node " + JSON.stringify({ node: node.id, title: node.title, kind: node.kind, scope, address, status, ...data }))

  async function run(scope: string, context: Context, label: string, address: string) {
    const levels = plan[scope]!
    const canvas = scope === "root" ? graph : graph.scopes![scope]!
    const byID = new Map(canvas.nodes.map((node) => [node.id, node]))
    const results = new Map<string, Outcome>()
    const outputs = Object.create(null) as Record<string, unknown>
    for (const [index, ids] of levels.entries()) {
      const nodes = ids.map((id) => byID.get(id)!)
      const phase = scope === "root" ? `${index + 1} · ${nodes.map((node) => node.title).join(" / ")}` : label
      if (scope === "root") host.phase(phase)
      // A level sees one stable set of previous results. Settling in graph order
      // keeps parallel completion order from changing assignment and replay.
      const outcomes = await Promise.allSettled(nodes.map(async (node): Promise<Outcome | undefined> => {
        const incoming = canvas.edges.filter((edge) =>
          edge.target === node.id && results.has(edge.source) && results.get(edge.source)?.branch === edge.branch,
        )
        const key = `${address}/${node.id}`
        if (node.kind !== "start" && incoming.length === 0 && !(scope === "root" && single)) {
          trace(scope, key, node, "skipped")
          return
        }
        if (++steps > 2_048) throw new Error("Exceeded the workflow node execution limit")
        trace(scope, key, node, "running")
        const previous = single && scope === "root" ? context.values : Object.fromEntries(incoming.map((edge) => [edge.source, results.get(edge.source)?.value]))
        try {
          const run = () => execute(node, context, phase, previous, key, canvas, (input) =>
            trace(scope, key, node, "running", snapshot(input, "input")))
          const retry = node.config?.retry
          const attempt = async (remaining: number): Promise<Outcome> => {
            try {
              return await run()
            } catch (error) {
              if (!remaining || /abort|denied|permission|stopped or skipped/i.test(String(error))) throw error
              if (++steps > 2_048) throw new Error("Exceeded the workflow node execution limit")
              if (retry?.intervalMs) await host.delay(retry.intervalMs)
              return attempt(remaining - 1)
            }
          }
          const result = retry?.enabled ? await attempt(retry.maxRetries) : await run()
          if (node.kind !== "assign") trace(scope, key, node, "completed", snapshot(result.value, "output"))
          return result
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          const fallback = node.config?.error === "branch" ? { error_message: detail } :
            node.config?.error === "default" ? node.config.fallback : undefined
          trace(scope, key, node, "failed", { detail: detail.slice(0, 2048), ...snapshot(fallback, "output") })
          if (node.config?.error === "branch") return { value: { error_message: detail }, branch: "error" }
          if (node.config?.error === "default") {
            const fallback = node.config.fallback
            return {
              value: fallback,
              ...(node.kind === "classifier" ? { branch: String(fallback) } : {}),
            }
          }
          throw new Error(`${node.title}: ${detail}`)
        }
      }))
      outcomes.forEach((settled, index) => {
        if (settled.status === "rejected") throw settled.reason
        if (!settled.value) return
        const node = nodes[index]!
        results.set(node.id, settled.value)
        context.values[node.id] = settled.value.value
        if (node.kind === "start") context.task = settled.value.value
        if (node.kind === "output") outputs[node.id] = settled.value.value
        if (node.kind !== "assign" || settled.value.branch === "error") return
        const variable = node.config!.variable!
        const value = settled.value.value
        try {
          const previous = context.vars[variable]
          const operation = node.config!.operation ?? "set"
          if (operation === "clear") delete context.vars[variable]
          if (operation === "set") context.vars[variable] = value
          if (["append", "extend", "remove-first", "remove-last"].includes(operation)) {
            const list = previous === undefined ? [] : previous
            if (!Array.isArray(list)) throw new Error(variable + " is not a list")
            if (operation === "extend" && !Array.isArray(value)) throw new Error("Extend requires an array")
            context.vars[variable] = operation === "append" ? [...list, value] : operation === "extend" ? list.concat(value) :
              operation === "remove-first" ? list.slice(1) : list.slice(0, -1)
          }
          if (["increment", "decrement", "multiply", "divide"].includes(operation)) {
            if (typeof previous !== "number" || typeof value !== "number") throw new Error(variable + " requires two numbers")
            const result = operation === "increment" ? previous + value : operation === "decrement" ? previous - value :
              operation === "multiply" ? previous * value : previous / value
            if (!Number.isFinite(result)) throw new Error("Assignment result is not finite")
            context.vars[variable] = result
          }
          context.values[node.id] = operation === "clear" ? null : context.vars[variable]
          results.set(node.id, { value: context.values[node.id] })
        } catch (error) {
          trace(scope, `${address}/${node.id}`, node, "failed", { detail: error instanceof Error ? error.message : String(error) })
          throw error
        }
        trace(scope, `${address}/${node.id}`, node, "completed", snapshot(results.get(node.id)?.value, "output"))
      })
    }
    if (scope === "root" && single) return Object.fromEntries(Array.from(results, ([id, result]) => [id, result.value]))
    if (Object.keys(outputs).length === 0) throw new Error("The selected branch did not reach an output node")
    return outputs
  }

  async function execute(node: Workbench.Node, context: Context, phase: string, previous: Record<string, unknown>, address: string, canvas: Workbench.Graph, record: (input: unknown) => void) {
    const config = node.config ?? {}
    const inputs = bindings(context, config.references)
    const input = () => read(context, config.input)
    const prompt = () => render(node.prompt, context, inputs)
    const withContext = () => {
      if (!config.contextSelector && !config.imageSelector) return prompt() + "\n\nTask and preceding results:\n" +
        JSON.stringify({ task: context.task, previous, ...(config.references ? { inputs } : {}) })
      return prompt() + (config.contextSelector ? "\n\nContext:\n" + text(read(context, config.contextSelector)) : "") +
        (Object.keys(inputs).length ? "\n\nInputs:\n" + JSON.stringify(inputs) : "")
    }
    const model = async (prompt: string, tools?: readonly string[], schema?: object) => {
      const media = config.imageSelector ? read(context, config.imageSelector) : undefined
      if (config.imageSelector && !media) throw new Error("Image variable has no value: " + config.imageSelector)
      const images = media === undefined ? undefined : Array.isArray(media) ? media : [media]
      record({ prompt, ...(config.systemPrompt ? { system: render(config.systemPrompt, context, inputs) } : {}),
        ...(images ? { images: images.map(image => ({ name: get(image, "name"), mime: get(image, "mime") })) } : {}) })
      const result = await host.agent(prompt, {
        agentType: node.agent || "general",
        label: node.title.trim(),
        phase,
        traceAddress: address,
        ...(config.model ? { model: config.model } : {}),
        ...(config.effort ? { effort: config.effort } : {}),
        ...(config.systemPrompt ? { systemPrompt: render(config.systemPrompt, context, inputs) } : {}),
        ...(config.sampling ? { sampling: config.sampling } : {}),
        ...(images ? { images } : {}),
        ...(config.maxTokens ? { maxTokens: config.maxTokens } : {}),
        ...(tools ? { allowedTools: tools } : {}),
        ...(schema ? { schema } : {}),
      })
      if (result === null) throw new Error(`Node "${node.title}" was stopped or skipped`)
      return result
    }
    switch (node.kind) {
      case "start": {
        record(context.task)
        return { value: config.fields?.length ? fields(context.task, config.fields) : context.task }
      }
      case "output": {
        const value = config.references ? inputs : previous
        record(value)
        for (const field of config.fields ?? []) {
          if (field.required && value[field.name] === undefined)
            throw new Error(`Required output "${field.name}" has no value from "${config.references?.[field.name] ?? field.name}"`)
        }
        return { value: config.fields?.length ? fields(value, config.fields, "Output") : value }
      }
      case "image-generation":
      case "video-generation": {
        if (!host.media) throw new Error("Media generation requires a visual workflow launch")
        // Older authored graphs used the model image selector for generated media.
        // Keep that reference rather than silently turning image-to-video into text-to-video.
        const source = config.input ?? config.imageSelector
        const reference = source ? read(context, source) : undefined
        if (source && !isMedia(reference, "image")) throw new Error("Select an image from a preceding node")
        const references = config.mediaInputs?.map(ref => {
          const asset = read(context, ref.source)
          const kind = ref.role === "reference_video" ? "video" : ref.role === "reference_audio" ? "audio" : "image"
          if (typeof asset !== "string" && !isMedia(asset, kind)) throw new Error("Missing " + kind + " reference: " + ref.source)
          return { role: ref.role, asset }
        })
        const instruction = render(node.prompt, context, inputs, (key, value) => {
          if (value != null && (typeof value !== "string" || value.trim())) return
          const ref = config.references?.[key] ?? key
          const [root, field, ...rest] = ref.split(".")
          const source = root === "task" ? canvas.nodes.find(entry => entry.kind === "start") :
            [graph, ...Object.values(graph.scopes ?? {})].flatMap(scope => scope.nodes).find(entry => entry.id === root)
          const declared = source?.config?.fields?.find(entry => entry.name === field)
          if (declared && !declared.required && (!rest.length || read(context, root + "." + field) == null)) return
          throw new Error(`Generation prompt has no value for "${ref}"`)
        })
        if (!instruction.trim()) throw new Error("Generation prompt is empty after resolving its variables")
        const request = { kind: node.kind === "image-generation" ? "image" : "video", model: config.model, title: node.title,
          prompt: instruction, ...(reference ? { reference } : {}), ...(config.size ? { size: config.size } : {}),
          ...(references?.length ? { references } : {}), ...(config.media ? { media: config.media } : {}),
          ...(config.seconds ? { seconds: config.seconds } : {}) }
        record(request)
        return { value: await host.media(address, request) }
      }
      case "agent":
      case "llm": {
        const declared = config.fields ?? []
        const schema = declared.length ? outputSchema(Object.fromEntries(declared.map((field) => [field.name, {
          description: [field.description, ...(["image", "video", "audio"].includes(field.type)
            ? ["Return the actual exported file inside the current project, with its project-relative path, filename and matching MIME type. The workflow verifies and registers it for downstream nodes. Missing or invalid files fail validation."] : [])].filter(Boolean).join(" "),
          ...(["image", "video", "audio"].includes(field.type) ? {
            type: "object", required: ["kind", "path", "name", "mime"],
            properties: { kind: { type: "string", const: field.type }, path: { type: "string", minLength: 1 },
              name: { type: "string", minLength: 1 }, mime: { type: "string", pattern: "^" + field.type + "/" } },
          } : { type: field.type, ...(field.type === "array" ? { items: {} } : {}) }),
        }])), declared.filter((field) => field.required).map((field) => field.name)) : undefined
        // Agent nodes retain authorized tools, while LLM nodes are text-only. Both
        // use the engine's structured-output contract; prose is never parsed as JSON.
        const result = await model(withContext(), node.kind === "llm" ? [] : config.allowedTools, config.filmDelivery && schema
          ? { ...schema, "x-stodex-film-delivery": config.filmDelivery, "x-stodex-film-sources": {
              ...(inputs.project !== undefined && { project: inputs.project }), ...(inputs.subtitles !== undefined && { subtitles: inputs.subtitles }),
              ...(inputs.exportFile !== undefined && { exportFile: inputs.exportFile }),
            } } : schema)
        return { value: declared.length ? fields(result, declared, "Output") : result }
      }
      case "condition": {
        if (config.branches) {
          record(Object.fromEntries(config.branches.flatMap((option) => option.rules.map((rule) => [rule.input, read(context, rule.input)]))))
          const branch = config.branches.find((branch) => choose(branch, context))?.id ?? "else"
          return { value: { branch }, branch }
        }
        const result = await model(withContext(), undefined, outputSchema({ matches: { type: "boolean" } }))
        const matches = get(result, "matches")
        if (typeof matches !== "boolean") throw new Error("Expected a yes/no decision")
        return { value: result, branch: matches ? "yes" : "no" }
      }
      case "classifier": {
        const classes = config.branches!.map((branch) => ({ id: branch.id, label: branch.label }))
        const result = await model(
          `${prompt()}\nSelect exactly one category.\nCategories: ${JSON.stringify(classes)}\nInput: ${text(input())}`,
          [], outputSchema({ branch: { type: "string", enum: classes.map((item) => item.id) } }),
        )
        const branch = get(result, "branch")
        if (typeof branch !== "string" || !classes.some((item) => item.id === branch))
          throw new Error("The classifier did not choose one of the configured categories")
        return { value: result, branch }
      }
      case "iteration":
      case "loop": {
        const list = input()
        record(list)
        if (node.kind === "iteration" && !Array.isArray(list)) throw new Error("Iteration requires an array")
        const items = node.kind === "iteration" && Array.isArray(list)
          ? list : Array.from({ length: config.count ?? 1 })
        if (items.length > 64) throw new Error("Process at most 64 items in one iteration")
        const vars = Object.assign(Object.create(null), context.vars)
        const excluded = Symbol("excluded")
        const each = async (item: unknown, index: number, previous: unknown) => {
          const local = { task: { item, index, previous }, values: Object.assign(Object.create(null), context.values),
            vars: node.kind === "loop" ? vars : Object.assign(Object.create(null), vars) }
          try {
            const value = await run(node.id, local, phase, `${address}/${index}`)
            return config.outputSelector ? read(local, config.outputSelector) : value
          } catch (error) {
            if (node.kind !== "iteration" || !config.iterationError || config.iterationError === "terminate") throw error
            return config.iterationError === "remove" ? excluded : null
          }
        }
        const finish = (values: unknown[]) => {
          const kept = values.filter((value) => value !== excluded)
          return config.flatten && kept.every(Array.isArray) ? kept.flat() : kept
        }
        if (node.kind === "iteration" && config.parallel) {
          const values: unknown[] = []
          const queue = items.entries()
          let stopped = false
          const workers = await Promise.allSettled(Array.from({ length: Math.min(items.length, config.parallelism ?? items.length) }, async () => {
            try {
              for (const [index, item] of queue) {
                if (stopped) return
                values[index] = await each(item, index, null)
              }
            } catch (error) {
              stopped = true
              throw error
            }
          }))
          const failure = workers.find((worker) => worker.status === "rejected")
          if (failure?.status === "rejected") throw failure.reason
          return { value: finish(values) }
        }
        const values: unknown[] = []
        for (const [index, item] of items.entries()) {
          const value = await each(item ?? null, index, values.at(-1) ?? list ?? null)
          values.push(value)
          if (config.until && compare(read({ ...context, task: value, vars }, config.until.input), config.until)) break
        }
        return { value: node.kind === "loop" ? values.at(-1) : finish(values) }
      }
      case "code": {
        const args = config.references ? inputs : { input: input(), previous }
        if (config.language === "python3" && config.references && optionalText.size) {
          // JSON omits undefined properties. A blank optional text control is
          // still a bound keyword argument when Python calls main().
          const start = canvas.nodes.find(node => node.kind === "start")
          for (const [name, ref] of Object.entries(config.references)) {
            const source = start && ref.startsWith("task.") ? start.id + ref.slice(4) : ref
            if (args[name] === undefined && optionalText.has(source)) args[name] = ""
          }
        }
        record(args)
        const source = config.language === "javascript-main" ? node.prompt + "\nreturn main(inputs)" : node.prompt
        const result = await host.code(source, args, config.language)
        return { value: config.fields?.length ? fields(result, config.fields, "Output") : result }
      }
      case "template": {
        if (config.language === "jinja2") {
          record(inputs)
          return { value: await host.code(node.prompt, inputs, "jinja2") }
        }
        const keys = [...node.prompt.matchAll(/\{\{\s*#?([\w.-]+)#?\s*\}\}/g)].map((match) => match[1])
        record(Object.fromEntries(keys.map((key) => [key, Object.hasOwn(inputs, key) ? inputs[key] : read(context, key)])))
        return { value: prompt() }
      }
      case "aggregate": {
        if (config.groups) {
          const groups = config.groups.map((group) => ({ group, values: group.inputs.map((ref) => read(context, ref)) }))
          record(Object.fromEntries(groups.map(({ group, values }) => [group.name, values])))
          return { value: Object.fromEntries(groups.map(({ group, values }) => {
            const value = values.find((entry) => entry !== undefined && entry !== null)
            if (value !== undefined && fieldType(value) !== group.type) throw new Error(group.name + " must be " + group.type)
            return [group.name, value ?? null]
          })) }
        }
        record(config.references ? inputs : previous)
        const values = config.references ? Object.values(inputs) : Object.values(previous)
        const output = values.find((value) => value !== undefined && value !== null)
        if (!config.aggregateType) return { value: output ?? null }
        if (output !== undefined && fieldType(output) !== config.aggregateType)
          throw new Error(`Aggregation output must be ${config.aggregateType}`)
        return { value: { output: output ?? null } }
      }
      case "assign": {
        const value = ["clear", "remove-first", "remove-last"].includes(config.operation ?? "") ? null :
          config.constant !== undefined ? config.constant : input()
        record(value)
        return { value }
      }
      case "extract": {
        const fields = config.fields!
        return { value: await model(`Extract the specified fields from the input.\n${prompt()}\n${text(input())}`, [],
          outputSchema(Object.fromEntries(fields.map((field) => [field.name, { type: field.type, description: field.description,
            ...(field.type === "array" ? { items: {} } : {}) }])), fields.filter((field) => field.required).map((field) => field.name)),
        ) }
      }
      case "list": {
        const list = input()
        record(list)
        if (!Array.isArray(list)) throw new Error("List operations require an array")
        const combined = config.method === "combined"
        let result = list
        if (config.method === "filter" || combined && config.rules?.length) result = result.filter((item) =>
          config.rules!.every((rule) => compare(read({ ...context, task: item }, rule.input), rule)))
        if (combined && config.serial !== undefined) {
          if (config.serial < 1 || config.serial > result.length) throw new Error("List position is out of range")
          result = [result[config.serial - 1]]
        }
        if (config.method === "sort-asc" || config.method === "sort-desc" || combined && config.sort) {
          const direction = config.method === "sort-asc" || combined && config.sort === "asc" ? 1 : -1
          const key = (item: unknown) => config.variable ? config.variable.split(".").reduce(get, item) : item
          result = result.toSorted((a, b) => {
            const x = key(a)
            const y = key(b)
            if (typeof x === "number" && typeof y === "number") return direction * (x - y)
            return direction * (text(x) < text(y) ? -1 : text(x) === text(y) ? 0 : 1)
          })
        }
        if (combined || !config.method || config.method === "slice")
          result = result.slice(config.offset ?? 0, (config.offset ?? 0) + (config.limit ?? result.length))
        return { value: combined ? { result, first_record: result[0] ?? null, last_record: result.at(-1) ?? null } : result }
      }
      case "knowledge":
        return { value: await model(
          `Search the current Stodex project library using workspace_read. List and read relevant pages, and return evidence with item IDs. Report an empty result if none match.\nQuery: ${text(input())}\n${prompt()}`,
          ["workspace_read"],
        ) }
      case "document":
        return { value: await model(
          `Use read to extract the actual contents of the project document at the given path. Report any read failure explicitly.\nPath: ${text(input())}\n${prompt()}`,
          ["read"],
        ) }
      case "http": {
        const http = config.http
        if (http) {
          const apply = (value: string) => render(value, context, inputs)
          const pairs = (values?: readonly Workbench.HttpPair[]) =>
            values?.map((pair) => ({ key: apply(pair.key), value: apply(pair.value) }))
          const body = http.body
          const authorization = http.authorization
          const request = {
            ...http,
            url: prompt(),
            failOnStatus: config.error === "branch" || config.error === "default",
            headers: pairs(http.headers),
            params: pairs(http.params),
            body: body && {
              ...body,
              text: body.type === "json" ? renderJsonBody(body.text ?? "", context) : body.text && apply(body.text),
              fields: pairs(body.fields),
            },
            authorization: authorization && {
              ...authorization,
              name: authorization.name && apply(authorization.name),
              username: authorization.username && apply(authorization.username),
              value: authorization.value && apply(authorization.value),
            },
          }
          const privateKey = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access_token|password)$/i
          record({ method: request.method, url: request.url,
            headers: Object.fromEntries((request.headers ?? []).map(({ key, value }) => [key,
              privateKey.test(key) || authorization?.name?.toLowerCase() === key.toLowerCase() ? "[redacted]" : value])),
            params: Object.fromEntries((request.params ?? []).map(({ key, value }) => [key, value])),
            body: request.body?.text ?? request.body?.fields,
          })
          return { value: await host.http(address, request) }
        }
        return { value: await model(
          `Use webfetch to retrieve this HTTP(S) URL with GET. Return its response content. Do not invent an HTTP result.\nURL: ${prompt() || text(input())}`,
          ["webfetch"],
        ) }
      }
      case "tool":
        return { value: await model(
          `Use the configured tool ${config.tool} with the supplied inputs. Return the actual result.\n${withContext()}`,
          [config.tool!],
        ) }
    }
  }

  function renderJsonBody(source: string, context: Context) {
    const whole = source.trim().match(/^\{\{\s*#?([\w.-]+)#?\s*\}\}$/)
    if (whole) {
      const value = read(context, whole[1])
      if (value === undefined) throw new Error("HTTP body references an unavailable variable")
      return typeof value === "string" ? value : JSON.stringify(value)
    }
    let quoted = false
    return source.replace(/\\.|"|\{\{\s*#?([\w.-]+)#?\s*\}\}/g, (match, reference?: string) => {
      if (match === '"') quoted = !quoted
      if (!reference) return match
      const value = read(context, reference)
      if (value === undefined) throw new Error("HTTP body references an unavailable variable")
      return quoted ? JSON.stringify(text(value)).slice(1, -1) : JSON.stringify(value)
    })
  }

  return run("root", {
    task: single ? get(host.input, "task") : host.input,
    values: Object.assign(Object.create(null), single && get(host.input, "values")),
    vars: Object.assign(Object.create(null), single && get(host.input, "vars")),
  }, "", "root")
}
