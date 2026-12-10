import { Script } from "node:vm"
import { Workbench } from "@stodex-ai/schema/workbench"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import { Schema } from "effect"
import { executeGraph, type WorkflowPlan } from "./workflow-runner"

import { jianyingExportTools } from "@stodex-ai/core/dynamic-workflow/permission"

const key = /^[a-zA-Z_][a-zA-Z0-9_-]{0,59}$/
const reference = /^(?:task|vars|env|n_[a-z0-9_-]+)(?:\.[a-zA-Z0-9_-]+)*$/
const staticRoles = new Set(["intake", "architect", "scheduler", "worker", "reviewer", "coordinator"])
const modelKinds = new Set(["agent", "llm", "condition", "classifier", "extract", "knowledge", "document", "http", "tool"])
const validKey = (value: string) => key.test(value) && !["__proto__", "constructor", "prototype"].includes(value)

export function workflowLevels(graph: Workbench.Workflow) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  return workflowPlan(graph).root!.map((level) => level.map((id) => nodes.get(id)!))
}

function workflowPlan(workflow: Workbench.Workflow, step?: Workbench.Node): WorkflowPlan {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(workflow.name) || workflow.name.length > 60)
    throw new Error("Use a short lowercase workflow name, for example research-delivery")
  const graphs = [workflow, ...Object.values(workflow.scopes ?? {})]
  const nodes = graphs.flatMap((graph) => graph.nodes)
  if (!nodes.length || nodes.length > 64 || graphs.reduce((total, graph) => total + graph.edges.length, 0) > 256)
    throw new Error("A workflow needs 1–64 nodes and at most 256 connections")
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length) throw new Error("Each node needs a unique ID")
  if (Object.keys(workflow.environment ?? {}).some((name) => !validKey(name)))
    throw new Error("Use letters, digits and underscores for environment variable names")
  const concurrency = workflow.settings?.maxConcurrency
  if (concurrency !== undefined && (concurrency < 1 || concurrency > 16))
    throw new Error("Concurrency must be between 1 and 16")

  const plan: WorkflowPlan = Object.create(null)
  const visit = (id: string, graph: Workbench.Graph, depth: number) => {
    if (depth > 3) throw new Error("Nest iteration and loop subflows at most three levels deep")
    if (plan[id]) throw new Error("Each loop and iteration needs its own subflow")
    plan[id] = id === "root" && step ? [[step.id]] : validateGraph(graph).map((level) => level.map((node) => node.id))
    graph.nodes
      .filter((node) => node.kind === "iteration" || node.kind === "loop")
      .forEach((node) => {
        const nested = workflow.scopes?.[node.id]
        if (!nested) throw new Error(`${node.title}: add a subflow`)
        visit(node.id, nested, depth + 1)
      })
  }
  if (step) validateNode(step)
  visit("root", step ? { nodes: [step], edges: [] } : workflow, 0)
  if (!step && Object.keys(plan).length !== graphs.length) throw new Error("Remove unused subflows from the workflow")
  // Single-node tests accept explicitly supplied upstream values even in incomplete drafts.
  if (!step) validateWorkflowReferences(workflow, plan)
  return plan
}

function validateWorkflowReferences(workflow: Workbench.Workflow, plan: WorkflowPlan) {
  const nodes = new Map([workflow, ...Object.values(workflow.scopes ?? {})].flatMap(graph => graph.nodes).map(node => [node.id, node]))
  const visit = (graph: Workbench.Graph, scope: string, inherited: Set<string>) => {
    const upstream = new Map<string, Set<string>>()
    for (const id of plan[scope]!.flat()) {
      const node = nodes.get(id)!
      const available = new Set(inherited)
      const incoming = graph.edges.filter(edge => edge.target === id)
      for (const edge of incoming) {
        available.add(edge.source)
        for (const ancestor of upstream.get(edge.source)!) available.add(ancestor)
      }
      upstream.set(id, available)
      const config = node.config ?? {}
      const nested = workflow.scopes?.[id]
      const expectType = (ref: string, allowed: Workbench.Field["type"][]) => {
        const [root, field, ...rest] = ref.split(".")
        const source = root === "task" ? graph.nodes.find(entry => entry.kind === "start") : nodes.get(root!)
        if (!source || rest.length || source.config?.error === "default") return
        const actual = field ? source.config?.fields?.find(entry => entry.name === field)?.type :
          source.kind === "image-generation" ? "image" : source.kind === "video-generation" ? "video" : undefined
        if (actual && !allowed.includes(actual))
          throw new Error(`${node.title}: "${ref}" supplies ${actual}; expected ${allowed.join(" or ")}`)
      }
      const check = (ref: string, options?: { nested?: boolean; optionalField?: boolean }) => {
        const [root, field] = ref.split(".")
        const child = options?.nested && nested
        // Start fields validate declared inputs without closing the caller's task object.
        // List predicates and iterations also replace task with their own local value.
        if (root === "vars" || root === "task") return
        if (root === "env") {
          if (field && !options?.optionalField && !Object.hasOwn(workflow.environment ?? {}, field))
            throw new Error(`${node.title}: unknown environment variable "${ref}"`)
          return
        }
        if (!available.has(root!) && !(child && child.nodes.some(entry => entry.id === root)))
          throw new Error(`${node.title}: "${ref}" does not reference an upstream node in this scope`)
        if (!field || options?.optionalField) return
        const source = nodes.get(root!)
        if (!source || source.config?.error === "default" || source.config?.error === "branch" && field === "error_message") return
        const names = workflowOutputNames(source)
        if (names && !names.includes(field))
          throw new Error(`${node.title}: "${ref}" is not a declared output of "${source.title}"`)
      }
      const refs = config.references ?? {}
      Object.values(refs).forEach(ref => check(ref))
      for (const ref of [config.input, config.contextSelector, config.imageSelector, ...(config.mediaInputs ?? []).map(input => input.source)])
        if (ref) check(ref)
      if (node.kind === "image-generation" || node.kind === "video-generation") {
        const image = config.input ?? config.imageSelector
        if (image) expectType(image, ["image", "object"])
        for (const input of config.mediaInputs ?? []) {
          const kind = input.role === "reference_video" ? "video" : input.role === "reference_audio" ? "audio" : "image"
          expectType(input.source, [kind, "object", "string"])
        }
      }
      for (const group of config.groups ?? []) group.inputs.forEach(ref => check(ref))
      for (const rule of [...(config.branches ?? []).flatMap(branch => branch.rules), ...(config.rules ?? []), ...(config.until ? [config.until] : [])])
        check(rule.input, { optionalField: ["exists", "not-exists", "empty", "not-empty", "is-null", "not-null"].includes(rule.operator) })
      if (config.outputSelector) check(config.outputSelector, { nested: true })

      const templates = [config.systemPrompt]
      if (["agent", "llm", "image-generation", "video-generation", "condition", "classifier", "extract", "knowledge", "document", "http", "tool"].includes(node.kind)
        || node.kind === "template" && config.language !== "jinja2") templates.push(node.prompt)
      const http = config.http
      if (http) {
        for (const pair of [...(http.headers ?? []), ...(http.params ?? []), ...(http.body?.fields ?? [])]) templates.push(pair.key, pair.value)
        templates.push(http.authorization?.name, http.authorization?.username, http.authorization?.value)
        if (http.body?.type !== "json") templates.push(http.body?.text)
        else for (const match of (http.body.text ?? "").matchAll(/\{\{\s*#?([\w.-]+)#?\s*\}\}/g)) check(match[1]!)
      }
      for (const template of templates)
        for (const match of (template ?? "").matchAll(/\{\{\s*#?([\w.-]+)#?\s*\}\}/g))
          if (!Object.hasOwn(refs, match[1]!)) check(match[1]!)
      if (node.kind === "output") {
        const names = config.references ? Object.keys(refs) : incoming.map(edge => edge.source)
        for (const field of config.fields ?? []) {
          if (field.required && !names.includes(field.name))
            throw new Error(`${node.title}: required output "${field.name}" has no input binding`)
          const bound = refs[field.name] ?? field.name
          // A legacy object field can carry a structured media reference; inspect it at execution.
          expectType(bound, ["video", "audio", "image"].includes(field.type) ? [field.type, "object"] :
            field.type === "object" ? ["object", "image", "video", "audio"] : [field.type])
        }
      }
      if (nested) visit(nested, id, available)
    }
  }
  visit(workflow, "root", new Set())
}

function workflowOutputNames(node: Workbench.Node): string[] | undefined {
  const config = node.config ?? {}
  if (config.fields?.length && ["llm", "agent", "code", "output", "extract"].includes(node.kind))
    return config.fields.map(field => field.name)
  if (node.kind === "image-generation" || node.kind === "video-generation")
    return ["kind", "name", "path", "mime", "bytes", "usage", ...(node.kind === "image-generation" ? ["images", "errors"] : [])]
  if (node.kind === "http" && config.http) return ["status_code", "body", "headers", "files"]
  if (node.kind === "aggregate") return config.groups?.map(group => group.name) ?? (config.aggregateType ? ["output"] : undefined)
  if (node.kind === "classifier" || node.kind === "condition" && config.branches) return ["branch"]
  if (node.kind === "condition") return ["matches"]
  if (node.kind === "list" && config.method === "combined") return ["result", "first_record", "last_record"]
  if (node.kind === "output" && config.references) return Object.keys(config.references)
}

function ports(node: Workbench.Node) {
  if (node.kind === "output") return []
  const branches = node.config?.branches
  const normal = node.kind === "condition"
    ? branches ? [...branches.map((branch) => branch.id), "else"] : ["yes", "no"]
    : node.kind === "classifier" ? branches?.map((branch) => branch.id) ?? [] : [undefined]
  return node.config?.error === "branch" ? [...normal, "error"] : normal
}

function validateGraph(graph: Workbench.Graph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  if (graph.nodes.filter((node) => node.kind === "start").length !== 1) throw new Error("Keep exactly one start node")
  if (!graph.nodes.some((node) => node.kind === "output")) throw new Error("Add an output node")
  graph.nodes.forEach(validateNode)
  const connections = new Set<string>()
  const incoming = new Map<string, Workbench.Edge[]>()
  const outgoing = new Map<string, Workbench.Edge[]>()
  graph.edges.forEach((edge) => {
    const source = nodes.get(edge.source)
    const target = nodes.get(edge.target)
    if (!source || !target || source === target || target.kind === "start" || source.kind === "output")
      throw new Error("Connections must join existing nodes from start toward output in the same canvas")
    if (!ports(source).includes(edge.branch)) throw new Error(`Choose a valid output port on "${source.title}"`)
    const key = `${edge.source}:${edge.target}:${edge.branch ?? ""}`
    if (connections.has(key)) throw new Error("Remove the duplicate connection")
    connections.add(key)
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge])
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge])
  })
  graph.nodes.forEach((node) => {
    if (node.kind !== "start" && !incoming.has(node.id)) throw new Error(`Connect every task to the start node: ${node.title}`)
    const outputs = outgoing.get(node.id) ?? []
    if (node.kind !== "output" && !outputs.length) throw new Error(`Connect every task to an output: ${node.title}`)
    if (!node.config?.branches && node.config?.error !== "branch") return
    if (ports(node).some((branch) => !outputs.some((edge) => edge.branch === branch)))
      throw new Error(`${node.title}: connect every configured branch`)
  })
  const levels = dependencyLevels(graph, incoming)
  if (!levels) throw new Error("A connection forms a loop. Use a Loop or Iteration node for repeated steps")
  return levels
}

function dependencyLevels(graph: Workbench.Graph, incoming: Map<string, Workbench.Edge[]>) {
  const completed = new Set<string>()
  const levels: Workbench.Node[][] = []
  while (completed.size < graph.nodes.length) {
    const ready = graph.nodes.filter((node) =>
      !completed.has(node.id) && (incoming.get(node.id) ?? []).every((edge) => completed.has(edge.source)),
    )
    if (!ready.length) return
    levels.push(ready)
    ready.forEach((node) => completed.add(node.id))
  }
  return levels
}

// Conversation tools supply coordinates before the editor can measure its cards.
// Use the editor's Arrange grid only when those coordinates overlap.
export function arrangeDraftNodes(workflow: Workbench.Workflow): Workbench.Workflow {
  const arrange = (graph: Workbench.Graph) => {
    const height = (node: Workbench.Node) => Math.max(node.description || node.prompt ? 84 : 62, 30 + ports(node).length * 25)
    const overlaps = graph.nodes.some((node, index) => graph.nodes.slice(index + 1).some((other) =>
      Math.abs(node.x - other.x) < 238 && node.y < other.y + height(other) && other.y < node.y + height(node)))
    if (!overlaps) return graph.nodes
    const incoming = new Map<string, Workbench.Edge[]>()
    for (const edge of graph.edges) incoming.set(edge.target, [...incoming.get(edge.target) ?? [], edge])
    const levels = dependencyLevels(graph, incoming)
    if (!levels) return graph.nodes
    const positions = new Map(levels.flatMap((level, column) =>
      level.map((node, row) => [node.id, { x: 72 + column * 312, y: 96 + row * 300 }] as const)))
    return graph.nodes.map((node) => ({ ...node, ...positions.get(node.id) }))
  }
  return { ...workflow, nodes: arrange(workflow), ...(workflow.scopes ? {
    scopes: Object.fromEntries(Object.entries(workflow.scopes).map(([id, graph]) => [id, { ...graph, nodes: arrange(graph) }])),
  } : {}) }
}

function validateNode(node: Workbench.Node) {
  if (!node.title.trim() || node.title.length > 100 || node.prompt.length > 20_000)
    throw new Error("Give each node a short title and keep its instructions under 20,000 characters")
  if (modelKinds.has(node.kind) && !(node.kind === "http" && node.config?.http) && staticRoles.has(node.agent.toLowerCase()))
    throw new Error("Static Workflow roles cannot run in a visual Dynamic Workflow")
  if (Math.abs(node.x) > 20_000 || Math.abs(node.y) > 20_000) throw new Error("Node is outside the canvas")
  const config = node.config ?? {}
  const invalid = (message: string) => new Error(`${node.title}: ${message}`)
  if (config.filmDelivery && (node.kind !== "agent" || config.filmDelivery.toleranceSeconds >= config.filmDelivery.seconds ||
    [["movie", "video"], ["project", "string"], ["subtitles", "string"]].some(([name, type]) =>
      !config.fields?.some(field => field.name === name && field.type === type && field.required))))
    throw invalid("Film delivery requires an Agent with required movie (video), project and subtitles (string) outputs and tolerance below the requested duration")
  if (config.filmDelivery && config.allowedTools?.some(name => !jianyingExportTools.includes(name)))
    throw invalid("The Jianying export node only accepts scoped computer-control tools. Move shell and file preparation to an upstream node; bind project and subtitles in config.references, or create a new project directly in Jianying.")
  if ((node.description?.length ?? 0) > 2000) throw invalid("keep the node description under 2,000 characters")
  if (config.model !== undefined && (!config.model.trim() || config.model.length > 256)) throw invalid("enter a model ID")
  if (node.kind === "image-generation" || node.kind === "video-generation") {
    if (!config.model || !/^[^/\s]+\/\S+$/.test(config.model)) throw invalid("select a configured provider/model")
    if (!node.prompt.trim()) throw invalid("enter a generation prompt")
    if ((config.input || config.imageSelector) && config.mediaInputs?.length) throw invalid("choose either a single image input or ordered media references")
    if (config.input && config.imageSelector && config.input !== config.imageSelector)
      throw invalid("choose one image input; input and imageSelector reference different values")
    const modelID = config.model.slice(config.model.indexOf("/") + 1)
    const roles = config.mediaInputs?.map(ref => ref.role) ?? (config.input || config.imageSelector ? [node.kind === "image-generation" ? "reference_image" as const : "first_frame" as const] : [])
    if (MediaGeneration.miniMaxTask(modelID)) {
      const problem = MediaGeneration.checkMiniMax(modelID, node.kind === "image-generation" ? "image" : "video", config.media ?? {}, roles, config.size, config.seconds)
      if (problem) throw invalid(problem)
    }
    if (config.size && !/^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(config.size)) throw invalid("enter the size as WIDTHxHEIGHT")
    if (config.seconds !== undefined && (node.kind !== "video-generation" || !Number.isInteger(config.seconds) || config.seconds < 1))
      throw invalid("enter a positive video duration in seconds")
  } else if (config.effort !== undefined && (!config.effort.trim() || config.effort.length > 64)) throw invalid("choose a valid reasoning effort")
  if (config.maxTokens !== undefined && config.maxTokens < 1) throw invalid("enter a positive output token limit")
  if (config.retry?.enabled && (!["code", "llm"].includes(node.kind) || config.retry.maxRetries > 10 || config.retry.intervalMs > 5000))
    throw invalid("use up to 10 retries with an interval of up to 5,000 ms on Code or LLM nodes")
  if (config.parallelism !== undefined && (config.parallelism < 1 || config.parallelism > 10))
    throw invalid("set iteration concurrency between 1 and 10")
  if ((["agent", "llm", "template", "code"].includes(node.kind) || (node.kind === "condition" && !config.branches))
    && !node.prompt.trim()) throw invalid("enter instructions or content")
  if (config.language && !(node.kind === "code" && ["javascript", "javascript-main", "python3"].includes(config.language) ||
    node.kind === "template" && ["template", "jinja2"].includes(config.language))) throw invalid("choose a language supported by this node")
  if (node.kind === "code" && config.input && !reference.test(config.input))
    throw invalid("config.input must be an upstream variable path such as n_start.story. Put runnable source code in node.prompt and bind named inputs in config.references. Use an Agent or Tool node for filesystem, network or desktop operations.")
  if (node.kind === "code" && config.language !== "python3") checkJavaScriptInputs(node)
  if (node.kind === "http" && config.http) {
    if (!node.prompt.trim()) throw invalid("enter an HTTP(S) URL")
    if (Object.values(config.http.timeout ?? {}).some((seconds) => seconds < 1 || seconds > 600))
      throw invalid("request timeouts must be between 1 and 600 seconds")
    if (config.http.retry && (config.http.retry.maxRetries > 10 || config.http.retry.intervalMs > 5_000))
      throw invalid("use at most 10 retries and an interval of up to 5,000 ms")
  }
  const fields = config.fields ?? []
  if (fields.length > 24 || fields.some((field) => !validKey(field.name)) ||
    new Set(fields.map((field) => field.name)).size !== fields.length)
    throw invalid("use distinct names for up to 24 fields")
  if (node.kind === "extract" && !fields.length) throw invalid("add at least one output field")
  for (const field of fields) {
    if ((field.type === "image" || field.type === "video" || field.type === "audio") && !["start", "agent", "output"].includes(node.kind))
      throw invalid("use media fields on a Start, Agent or Output node")
    if (field.widget && (field.type !== "string" || node.kind !== "start"))
      throw invalid("only text start fields have a text, paragraph or select control")
    if (field.widget === "select" && (!field.options?.length || field.options.some((value) => !value.trim()) ||
      new Set(field.options).size !== field.options.length)) throw invalid("enter distinct non-empty select options")
    if (field.maxLength !== undefined && (field.type !== "string" || field.maxLength < 1))
      throw invalid("enter a positive text length limit")
    if (field.default !== undefined) {
      const value = field.default
      const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value
      if (node.kind !== "start" || type !== field.type)
        throw invalid(`the default for "${field.name}" must match its start input type (${field.type})`)
      if (typeof value === "string" && field.maxLength !== undefined && value.length > field.maxLength)
        throw invalid(`the default for "${field.name}" exceeds its length limit`)
      if (field.widget === "select" && (typeof value !== "string" || !field.options?.includes(value)))
        throw invalid(`the default for "${field.name}" must be one of the configured options`)
    }
  }
  const branches = config.branches ?? []
  if (config.branches && (
    branches.length < (node.kind === "classifier" ? 2 : 1) || branches.length > 8 ||
    new Set(branches.map((branch) => branch.id)).size !== branches.length ||
    branches.some((branch) => !validKey(branch.id) || ["else", "error"].includes(branch.id) || !branch.label.trim() ||
      (node.kind === "condition" && (!branch.rules.length || branch.rules.length > 12)))
  )) throw invalid("configure distinct branches with names and matching rules")
  if (node.kind === "classifier" && !config.branches) throw invalid("add at least two categories")
  if (node.kind === "loop" && (!config.count || config.count > 32)) throw invalid("enter a loop limit from 1 to 32")
  if (node.kind === "assign" && (!config.variable || !validKey(config.variable))) throw invalid("enter a variable name")
  if (config.serial !== undefined && config.serial < 1) throw invalid("list positions start at 1")
  if (config.groups && (!config.groups.length || new Set(config.groups.map((group) => group.name)).size !== config.groups.length ||
    config.groups.some((group) => !validKey(group.name) || !group.inputs.length || group.inputs.some((input) => !reference.test(input)))))
    throw invalid("configure a distinct name and at least one variable per aggregation group")
  if (node.kind === "tool" && (!config.tool || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(config.tool)))
    throw invalid("enter the ID of an installed tool")
  if (config.allowedTools !== undefined && (node.kind !== "agent" ||
      config.allowedTools.some(id => !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(id)) ||
      new Set(config.allowedTools.map(id => id.toLowerCase())).size !== config.allowedTools.length))
    throw invalid("only Agent nodes can specify allowedTools; use distinct, exact tool IDs or an empty list for no tools")
  if (config.error === "default" && config.fallback === undefined) throw invalid("enter a JSON fallback value")
  if (node.kind === "condition" && config.error === "default") throw invalid("use an exception branch for condition errors")
  if (node.kind === "classifier" && config.error === "default" &&
    !branches.some((branch) => branch.id === config.fallback)) throw invalid("choose a category ID as fallback")
  if (config.error && config.error !== "stop" && (node.kind === "start" || node.kind === "output" || node.kind === "assign"))
    throw invalid("this node cannot continue after an error")
  if (node.kind === "list" && config.method === "filter" && !config.rules?.length) throw invalid("add a filter rule")
  const rules = [...branches.flatMap((branch) => branch.rules), ...(config.rules ?? []), ...(config.until ? [config.until] : [])]
  const refs = Object.entries(config.references ?? {})
  if (refs.some(([name]) => !validKey(name)) ||
    [...refs.map(([, value]) => value), ...(config.input ? [config.input] : []), ...(config.imageSelector ? [config.imageSelector] : []), ...(config.contextSelector ? [config.contextSelector] : []), ...(config.mediaInputs ?? []).map(ref => ref.source), ...(config.outputSelector ? [config.outputSelector] : []), ...rules.map((rule) => rule.input)]
      .some((value) => !reference.test(value))) throw invalid("choose a valid variable reference")
  if (rules.some((rule) => !["empty", "not-empty", "is-null", "not-null", "exists", "not-exists"].includes(rule.operator) && rule.value === undefined))
    throw invalid("enter a value for each comparison")
  if (rules.some((rule) => ["in", "not-in", "all-of"].includes(rule.operator) && !Array.isArray(rule.value)))
    throw invalid("enter a JSON array for a membership comparison")
}

function checkJavaScriptInputs(node: Workbench.Node) {
  const source = `function(inputs) { "use strict";\n${node.prompt}\n}`
  new Script(`(${source})`)
  const names = Object.keys(node.config?.references ?? {}).filter(name =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && node.prompt.includes(name) &&
    !(name in globalThis) && !["inputs", "arguments", "this", "true", "false", "null", "input", "args", "serialize"].includes(name))
  if (!names.length) return
  // Bun applies defines to free identifiers only, preserving local declarations,
  // destructuring, property names, comments and strings without evaluating user code.
  let marker = "__stodexUnboundInput"
  while (node.prompt.includes(marker)) marker += "_"
  const defines = Object.fromEntries(names.map((name, i) => [name, `${marker}.slot${i}_`]))
  const checked = new Bun.Transpiler({ loader: "js", define: defines }).transformSync("export default " + source)
  const unbound = names.filter(name => checked.includes(defines[name]))
  if (unbound.length) throw new Error(`${node.title} (${node.id}): JavaScript input variables are properties of inputs. Replace ${unbound.map(name => `${name} with inputs.${name}`).join(", ")} or destructure them from inputs inside node.prompt.`)
}

export function compileWorkflow(item: Pick<Workbench.Item, "data" | "id" | "revision" | "description" | "title">, nodeID?: string) {
  if (item.data.kind !== "workflow") throw new Error("This item is not a workflow")
  const workflow = item.data
  const step = nodeID && [workflow, ...Object.values(workflow.scopes ?? {})].flatMap(canvas => canvas.nodes).find(node => node.id === nodeID)
  if (nodeID && !step) throw new Error("The selected node no longer exists")
  const plan = workflowPlan(workflow, step || undefined)
  const graph = step ? { ...workflow, nodes: [step], edges: [], scopes: Object.fromEntries(
    Object.entries(workflow.scopes ?? {}).filter(([scope]) => Object.hasOwn(plan, scope)),
  ) } : workflow
  const rootNodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const name = `studio-${graph.name}-${item.id.slice(-8)}`
  const source = [
    `// Stodex visual workflow ${item.id}`,
    `// Revision: ${item.revision}`,
    `// Max concurrency: ${graph.settings?.maxConcurrency ?? 3}`,
    `// Canvas: ${JSON.stringify({ itemID: item.id, revision: item.revision, title: item.title, execution: step ? "node" : "graph",
      steps: plan.root?.flat().map((id) => ({ id, title: rootNodes.get(id)!.title })) })}`,
    `export const meta = ${JSON.stringify({ name, description: item.description.trim() || item.title })}`,
    // Literal JSON cannot add executable code or introduce an import.
    `return (${executeGraph.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(graph))}), JSON.parse(${JSON.stringify(JSON.stringify(plan))}), { input: args, agent, phase, log, code: __stodexVisualCode, http: __stodexVisualHttp, media: __stodexVisualMedia, delay: __stodexVisualDelay }, ${Boolean(step)})`,
    "",
  ].join("\n")
  return { name, source }
}

const canvasHeader = /^(\/\/ Stodex visual workflow (wsi_[a-f0-9]{12}_[a-f0-9-]{36})\r?\n\/\/ Revision: ([a-f0-9-]+))\r?\n(?:\/\/ Run mode: (draft|published)\r?\n)?/

export function setCanvasRunMode(source: string, mode: "draft" | "published") {
  return source.replace(canvasHeader, `$1\n// Run mode: ${mode}\n`)
}

export function canvasRunOrigin(source: string): Workbench.RunOrigin | undefined {
  const header = canvasHeader.exec(source)
  if (!header) return
  const mode = header[4]
  // Older compiler versions included the single-step flag only at the invocation site.
  const legacy = / delay: __stodexVisualDelay \}, (true|false)\)\s*$/.exec(source)?.[1]
  const run: Workbench.RunOrigin = {
    itemID: header[2], revision: header[3],
    ...(mode === "draft" || mode === "published" ? { mode } : {}),
    ...(legacy ? { execution: legacy === "true" ? "node" : "graph" } : {}),
  }
  const fields = /^\/\/ Max concurrency: [0-9]+\r?\n\/\/ Canvas: (.+)\r?\n/.exec(source.slice(header[0].length))?.[1]
  if (fields) {
    const data = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(fields)
    if (data._tag === "Some") {
      const origin = Schema.decodeUnknownOption(Workbench.RunOrigin)(data.value)
      if (origin._tag === "Some" && origin.value.itemID === run.itemID && origin.value.revision === run.revision)
        return { ...run, ...(origin.value.title ? { title: origin.value.title } : {}),
          ...(origin.value.execution ? { execution: origin.value.execution } : {}),
          ...(origin.value.steps ? { steps: origin.value.steps } : {}) }
    }
  }
  return run
}

export function canvasRunGraph(source: string): Workbench.Workflow | undefined {
  // Read the compiled graph argument as JSON. Historical view must never execute saved scripts.
  const literal = /JSON\.parse\(("(?:[^"\\]|\\.)*")\), JSON\.parse\("(?:[^"\\]|\\.)*"\), \{ input: args, agent, phase, log, code: __stodexVisualCode, http: __stodexVisualHttp,(?: media: __stodexVisualMedia,)? delay: __stodexVisualDelay \}, (?:true|false)\)\s*$/.exec(source)?.[1]
  if (!literal) return
  const decodeJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
  const encoded = decodeJson(literal)
  if (encoded._tag !== "Some" || typeof encoded.value !== "string") return
  const json = decodeJson(encoded.value)
  if (json._tag !== "Some") return
  const graph = Schema.decodeUnknownOption(Workbench.Workflow)(json.value)
  return graph._tag === "Some" ? graph.value : undefined
}

export async function checkCanvasWorkflow(input: Pick<Workbench.Save, "title" | "description" | "data"> & { id?: string; revision?: string }, nodeID?: string) {
  const compiled = compileWorkflow({ ...input, id: input.id ?? "draft", revision: input.revision ?? "" }, nodeID)
  const { parseScript, validatePythonNode } = await import("@stodex-ai/workflow-engine")
  parseScript(compiled.source)
  if (input.data.kind === "workflow") {
    const selected = nodeID ? canvasRunGraph(compiled.source) ?? input.data : input.data
    const nodes = [selected, ...Object.values(selected.scopes ?? {})].flatMap(graph => graph.nodes)
    await Promise.all(nodes.filter(node => node.kind === "code" && node.config?.language === "python3")
      .map(node => validatePythonNode(node.prompt).catch(error => {
        throw new Error(`${node.title}: ${error instanceof Error ? error.message : String(error)}`)
      })))
  }
  return compiled
}
