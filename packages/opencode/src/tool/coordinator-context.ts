import { Token } from "@/util/token"
import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import {
  coordinatorSessionJob,
  effectiveTaskWorkdir,
  type CoordinatorExecution,
  type TaskGraphTask,
  type TaskRuntime,
} from "./coordinator-state"
import { readToolExecutions, type ToolExecution } from "./coordinator-evidence"
import { loadDomainProfile } from "./domain-profile"

export const CAPSULE_VERSION = "capsule-v1"
const CAPSULE_TOKEN_BUDGET = 3_000
const FULL_FILE_BYTES = 12_000

export interface TaskContextCapsule {
  version: typeof CAPSULE_VERSION
  role: "worker" | "reviewer"
  task_id: string
  spec_hash: string
  project_root: string
  path_placeholders: {
    "<project_root>": string
    "<execution_root>": string
  }
  task: {
    title: string
    type: string
    description?: string
    prompt?: string
    domain_ref?: string
    verification_mode?: TaskGraphTask["verification_mode"]
    review_mode?: TaskGraphTask["review_mode"]
    acceptance_criteria: string[]
    outputs: string[]
    workdir: string
    verifiers: string[]
  }
  domain_profile?: {
    ref: string
    available: boolean
    display_name?: string
    production_checklist?: string[]
    evidence_required?: string[]
    review_checklist?: string[]
    review_report_must_include?: string[]
  }
  artifact_revision?: string
  files: Array<{
    path: string
    sha256: string
    bytes: number
    mode: "full" | "outline"
    content: string
  }>
  allowed_paths: string[]
  upstream_contracts: Array<{ task_id: string; title: string; outputs: string[]; handoff?: string }>
  downstream_contracts: Array<{ task_id: string; title: string; outputs: string[] }>
  verification: Array<
    Pick<ToolExecution, "tool" | "ok" | "startedAt" | "endedAt" | "outputExcerpt"> &
      Partial<Pick<ToolExecution, "command" | "exitCode">>
  >
  previous_failures: NonNullable<TaskRuntime["failure_history"]>
  estimated_tokens: number
  truncated: boolean
}

export function buildTaskContextCapsule(input: {
  execution: CoordinatorExecution
  task: TaskGraphTask
  runtime: TaskRuntime
  taskMap: Map<string, TaskGraphTask>
  role: "worker" | "reviewer"
  spec_hash: string
}) {
  const dependencies = (input.task.dependencies ?? [])
    .map((dependency) => input.taskMap.get(typeof dependency === "string" ? dependency : dependency.task_id))
    .filter((task): task is TaskGraphTask => task !== undefined)
  const upstream = dependencies.slice(0, 8).map((task) => ({
    task_id: task.id,
    title: task.title.slice(0, 200),
    outputs: (task.outputs ?? []).slice(0, 12).map((item) => item.slice(0, 300)),
    handoff: readText(path.join(input.execution.directory, "artifacts", task.id, "handoff.md"), 500),
  }))
  const downstream =
    input.role === "reviewer"
      ? [...input.taskMap.values()]
          .filter((task) => task.id !== input.task.id && dependsOn(input.taskMap, task, input.task.id))
          .slice(0, 12)
          .map((task) => ({
            task_id: task.id,
            title: task.title.slice(0, 200),
            outputs: (task.outputs ?? []).slice(0, 12).map((item) => item.slice(0, 300)),
          }))
      : []
  const task: TaskContextCapsule["task"] = {
    title: input.task.title.slice(0, 200),
    type: input.task.type.slice(0, 100),
    ...(input.task.description ? { description: input.task.description.slice(0, 800) } : {}),
    ...(input.task.prompt ? { prompt: input.task.prompt.slice(0, 1_200) } : {}),
    ...(input.task.domain_ref ? { domain_ref: input.task.domain_ref.slice(0, 200) } : {}),
    ...(input.task.verification_mode ? { verification_mode: input.task.verification_mode } : {}),
    ...(input.task.review_mode ? { review_mode: input.task.review_mode } : {}),
    acceptance_criteria: (input.task.acceptance_criteria ?? []).slice(0, 12).map((item) => item.slice(0, 300)),
    outputs: (input.task.outputs ?? []).slice(0, 32).map((item) => item.slice(0, 300)),
    workdir: effectiveTaskWorkdir(input.task),
    verifiers: (input.task.constraints?.verifiers ?? []).slice(0, 8).map((item) => item.slice(0, 200)),
  }
  const domain = input.task.domain_ref ? loadDomainProfile(input.execution.project_directory, input.task.domain_ref) : null
  const domainSources = domain
    ? input.role === "worker"
      ? [domain.production_checklist, domain.evidence_spec.required]
      : [domain.review_checklist, domain.review_report_must_include ?? []]
    : []
  const domainTruncated = domainSources.some(
    (rules) => rules.length > 8 || rules.some((rule) => String(rule).length > 240),
  )
  const domainProfile: TaskContextCapsule["domain_profile"] = input.task.domain_ref
    ? domain
      ? {
          ref: domain.ref,
          available: true,
          display_name: domain.display_name.slice(0, 200),
          ...(input.role === "worker" && domain.production_checklist.length > 0
            ? { production_checklist: ruleExcerpts(domain.production_checklist) }
            : {}),
          ...(input.role === "worker" && domain.evidence_spec.required.length > 0
            ? { evidence_required: ruleExcerpts(domain.evidence_spec.required) }
            : {}),
          ...(input.role === "reviewer" && domain.review_checklist.length > 0
            ? { review_checklist: ruleExcerpts(domain.review_checklist) }
            : {}),
          ...(input.role === "reviewer" && (domain.review_report_must_include?.length ?? 0) > 0
            ? { review_report_must_include: ruleExcerpts(domain.review_report_must_include ?? []) }
            : {}),
        }
      : { ref: input.task.domain_ref.slice(0, 200), available: false }
    : undefined
  const anchors = [
    "package.json",
    "tsconfig.json",
    "jsconfig.json",
    "vite.config.ts",
    "vite.config.js",
    "src/main.ts",
    "src/main.js",
    "src/App.vue",
  ]
  const candidates = [
    ...(input.task.outputs ?? []),
    ...(input.role === "worker" ? dependencies.flatMap((task) => task.outputs ?? []) : []),
    ...(input.role === "worker" ? anchors : []),
  ]
  const allowed = [...new Set(candidates.map(normalize).filter((item) => safeRelative(item)))]
    .filter((item) => fs.existsSync(path.join(input.execution.project_directory, item)))
    .filter((item) => fs.statSync(path.join(input.execution.project_directory, item)).isFile())
    .slice(0, 32)
  const workerJob = input.runtime.artifact_job_id
    ? coordinatorSessionJob(input.execution.project_directory, input.runtime.artifact_job_id)
    : null
  const records =
    input.role === "reviewer" &&
    workerJob?.execution_id === input.execution.id &&
    workerJob.task_id === input.task.id &&
    workerJob.role === "worker"
      ? readToolExecutions(input.execution.directory, input.task.id, "worker", {
          executionID: input.execution.id,
          dispatchKey: workerJob.dispatch_key,
          jobID: workerJob.id,
          ...(input.runtime.artifact_spec_hash ? { specHash: input.runtime.artifact_spec_hash } : {}),
        })
      : []
  const redact = (value: string) =>
    redactKnownRoots(value, [
      [input.execution.directory, "<execution_root>"],
      [input.execution.project_directory, "<project_root>"],
    ])
  let verificationTruncated = records.length > 6
  const verification = records.slice(-6).map((record) => {
    const command = record.command ? redact(record.command) : undefined
    const outputExcerpt = redact(record.outputExcerpt)
    verificationTruncated ||= (command?.length ?? 0) > 500 || outputExcerpt.length > 400
    return {
      tool: record.tool,
      ok: record.ok,
      ...(command ? { command: command.slice(0, 500) } : {}),
      ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      outputExcerpt: outputExcerpt.slice(0, 400),
    }
  })
  const previousFailures = (input.runtime.failure_history ?? [])
    .slice(-3)
    .map((failure) => ({ ...failure, detail: failure.detail.slice(0, 300) }))
  let used = Token.estimate(
    JSON.stringify({
      version: CAPSULE_VERSION,
      role: input.role,
      task_id: input.task.id,
      spec_hash: input.spec_hash,
      project_root: input.execution.project_directory,
      task,
      domain_profile: domainProfile,
      allowed_paths: allowed,
      upstream_contracts: upstream,
      downstream_contracts: downstream,
      verification,
      previous_failures: previousFailures,
    }),
  )
  let truncated =
    domainTruncated ||
    verificationTruncated ||
    allowed.length < candidates.length ||
    dependencies.length > upstream.length ||
    (input.role === "reviewer" &&
      downstream.length <
        [...input.taskMap.values()].filter(
          (item) => item.id !== input.task.id && dependsOn(input.taskMap, item, input.task.id),
        ).length) ||
    (input.task.description?.length ?? 0) > 800 ||
    (input.task.prompt?.length ?? 0) > 1_200 ||
    input.task.title.length > 200 ||
    input.task.type.length > 100 ||
    (input.task.domain_ref?.length ?? 0) > 200 ||
    (input.task.acceptance_criteria?.length ?? 0) > 12 ||
    (input.task.outputs?.length ?? 0) > 32 ||
    (input.task.constraints?.verifiers?.length ?? 0) > 8
  const files = allowed.flatMap((relative) => {
    const absolute = path.join(input.execution.project_directory, relative)
    const buffer = fs.readFileSync(absolute)
    const content = buffer.toString("utf-8")
    const rendered = buffer.byteLength <= FULL_FILE_BYTES ? content : outline(relative, content)
    const remaining = Math.max(0, CAPSULE_TOKEN_BUDGET - used - 200)
    if (remaining === 0) {
      truncated = true
      return []
    }
    const tokens = Token.estimate(rendered)
    const selected = tokens <= remaining ? rendered : rendered.slice(0, remaining * 4)
    used += Token.estimate(selected)
    truncated ||= selected.length < rendered.length
    return [
      {
        path: relative,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        bytes: buffer.byteLength,
        mode: buffer.byteLength <= FULL_FILE_BYTES ? ("full" as const) : ("outline" as const),
        content: selected,
      },
    ]
  })
  const capsule: TaskContextCapsule = {
    version: CAPSULE_VERSION,
    role: input.role,
    task_id: input.task.id,
    spec_hash: input.spec_hash,
    project_root: input.execution.project_directory,
    path_placeholders: {
      "<project_root>": "执行命令前替换为本 capsule 的 project_root",
      "<execution_root>": "执行命令前替换为 dispatch 声明的当前执行实例产物根目录",
    },
    task,
    ...(domainProfile ? { domain_profile: domainProfile } : {}),
    ...(input.runtime.artifact_revision ? { artifact_revision: input.runtime.artifact_revision } : {}),
    files,
    allowed_paths: allowed,
    upstream_contracts: upstream,
    downstream_contracts: downstream,
    verification,
    previous_failures: previousFailures,
    estimated_tokens: used,
    truncated,
  }
  let estimated = Token.estimate(JSON.stringify(capsule))
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.files.length > 0) {
    const file = capsule.files.at(-1)!
    const nextLength = Math.max(0, file.content.length - (estimated - CAPSULE_TOKEN_BUDGET) * 4 - 100)
    if (nextLength === 0) capsule.files.pop()
    else file.content = file.content.slice(0, nextLength)
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.upstream_contracts.length > 0) {
    const contract = capsule.upstream_contracts.at(-1)!
    if (contract.handoff) contract.handoff = undefined
    else if (contract.outputs.length > 0) contract.outputs.pop()
    else capsule.upstream_contracts.pop()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.downstream_contracts.length > 0) {
    const contract = capsule.downstream_contracts.at(-1)!
    if (contract.outputs.length > 0) contract.outputs.pop()
    else capsule.downstream_contracts.pop()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.verification.length > 0) {
    capsule.verification.shift()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.previous_failures.length > 0) {
    capsule.previous_failures.shift()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.allowed_paths.length > 0) {
    const removed = capsule.allowed_paths.pop()
    capsule.files = capsule.files.filter((entry) => entry.path !== removed)
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.task.acceptance_criteria.length > 0) {
    capsule.task.acceptance_criteria.pop()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.task.prompt) {
    capsule.task.prompt = capsule.task.prompt.slice(0, Math.max(0, capsule.task.prompt.length - 400)) || undefined
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.task.description) {
    capsule.task.description =
      capsule.task.description.slice(0, Math.max(0, capsule.task.description.length - 400)) || undefined
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.task.outputs.length > 0) {
    capsule.task.outputs.pop()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  while (estimated > CAPSULE_TOKEN_BUDGET && capsule.task.verifiers.length > 0) {
    capsule.task.verifiers.pop()
    capsule.truncated = true
    estimated = Token.estimate(JSON.stringify(capsule))
  }
  capsule.estimated_tokens = estimated
  const file = capsulePath(input.execution, input.task.id, input.role)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(capsule, null, 2), "utf-8")
  return capsule
}

function ruleExcerpts(rules: string[]) {
  return rules.slice(0, 8).map((rule) => String(rule).slice(0, 240))
}

function redactKnownRoots(value: string, roots: ReadonlyArray<readonly [string, string]>) {
  return roots
    .map(([root, replacement]) => ({ root: path.resolve(root), replacement }))
    .sort((left, right) => right.root.length - left.root.length)
    .reduce((text, item) => {
      const variants = new Set([item.root, item.root.replaceAll("\\", "/"), item.root.replaceAll("/", "\\")])
      return [...variants].reduce(
        (current, variant) =>
          current.replace(
            new RegExp(variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), process.platform === "win32" ? "gi" : "g"),
            item.replacement,
          ),
        text,
      )
    }, value)
}

export function readTaskContextCapsule(execution: CoordinatorExecution, taskID: string, role: "worker" | "reviewer") {
  const parsed = JSON.parse(fs.readFileSync(capsulePath(execution, taskID, role), "utf-8")) as TaskContextCapsule
  if (parsed.version !== CAPSULE_VERSION || parsed.task_id !== taskID || parsed.role !== role) {
    throw new Error("Task context capsule identity mismatch")
  }
  return parsed
}

export function capsulePath(execution: CoordinatorExecution, taskID: string, role: "worker" | "reviewer") {
  return path.join(execution.directory, "artifacts", taskID, `context-${role}.json`)
}

function outline(relative: string, content: string) {
  if (relative.toLowerCase().endsWith(".json")) {
    try {
      const parsed = JSON.parse(content)
      if (Array.isArray(parsed)) {
        return JSON.stringify(
          {
            kind: "json_array",
            length: parsed.length,
            item_keys:
              parsed[0] && typeof parsed[0] === "object" && !Array.isArray(parsed[0]) ? Object.keys(parsed[0]) : [],
            sample: parsed.slice(0, 2),
          },
          null,
          2,
        )
      }
      if (parsed && typeof parsed === "object") {
        return JSON.stringify({ kind: "json_object", keys: Object.keys(parsed), sample: parsed }, null, 2).slice(
          0,
          8_000,
        )
      }
    } catch {
      // Fall through to the generic text outline.
    }
  }
  const lines = content.split(/\r?\n/)
  return [
    `[outline lines=${lines.length} chars=${content.length}]`,
    ...lines.slice(0, 80),
    ...(lines.length > 120 ? ["...", ...lines.slice(-40)] : lines.slice(80)),
  ].join("\n")
}

function readText(file: string, limit: number) {
  try {
    return fs.readFileSync(file, "utf-8").trim().slice(0, limit) || undefined
  } catch {
    return undefined
  }
}

function normalize(value: string) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function safeRelative(value: string) {
  return (
    value.length > 0 && !path.isAbsolute(value) && !value.split("/").includes("..") && !value.startsWith(".stodex/")
  )
}

function dependsOn(taskMap: Map<string, TaskGraphTask>, task: TaskGraphTask, target: string) {
  const pending = (task.dependencies ?? []).map((dependency) =>
    typeof dependency === "string" ? dependency : dependency.task_id,
  )
  const visited = new Set<string>()
  while (pending.length > 0) {
    const id = pending.pop()!
    if (id === target) return true
    if (visited.has(id)) continue
    visited.add(id)
    const dependency = taskMap.get(id)
    if (!dependency) continue
    pending.push(...(dependency.dependencies ?? []).map((item) => (typeof item === "string" ? item : item.task_id)))
  }
  return false
}

export * as CoordinatorContext from "./coordinator-context"
