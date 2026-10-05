import path from "node:path"
import type { PermissionSavedInfo } from "@opencode-ai/sdk/v2"
import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import { PermissionRuleList } from "../src-claude/components/permissions/rules/PermissionRuleList"
import { getEmptyToolPermissionContext } from "../src-claude/Tool"
import type { ToolPermissionContext } from "../src-claude/Tool"
import { useAppStateStore } from "../src-claude/state/AppState"
import { installPermissionBoundary } from "../src-claude/stodex/permission-boundary"
import type { PermissionBoundary } from "../src-claude/stodex/permission-boundary"
import type {
  PermissionBehavior,
  PermissionRule,
  PermissionRuleValue,
} from "../src-claude/utils/permissions/PermissionRule"
import type { PermissionUpdate } from "../src-claude/utils/permissions/PermissionUpdateSchema"
import { permissionRuleValueToString } from "../src-claude/utils/permissions/permissionRuleParser"

export type ClaudePermissionData = {
  project: Record<string, unknown>
  global: Record<string, unknown>
  saved: PermissionSavedInfo[]
}

export function ClaudePermissionsPanel({
  project,
  global,
  saved,
  onRemoveSaved,
  onUpdateConfig,
  onDone,
}: ClaudePermissionData & {
  onRemoveSaved: (id: string) => Promise<void>
  onUpdateConfig: (scope: "project" | "global", config: Record<string, unknown>) => Promise<void>
  onDone: (result?: string) => void
}) {
  const store = useAppStateStore()
  const [ready, setReady] = useState(false)
  const configRef = useRef({ project, global })
  const savedRef = useRef(saved)
  const pendingRef = useRef(Promise.resolve())
  const callbacksRef = useRef({ onRemoveSaved, onUpdateConfig })
  callbacksRef.current = { onRemoveSaved, onUpdateConfig }

  const [boundary] = useState<PermissionBoundary>(() => ({
    persistUpdate: (update) => {
      const scope = permissionScope(update.destination)
      if (!scope) return false
      const next = applyStodexPermissionUpdate(configRef.current[scope], update)
      configRef.current = { ...configRef.current, [scope]: next }
      pendingRef.current = pendingRef.current.then(
        () => callbacksRef.current.onUpdateConfig(scope, { permission: readPermission(next) }),
        () => callbacksRef.current.onUpdateConfig(scope, { permission: readPermission(next) }),
      )
      void pendingRef.current.catch(() => undefined)
      return true
    },
    deleteRule: (rule) => {
      if (rule.source === "session") {
        const ids = savedRef.current
          .filter((item) => permissionSavedRuleKey(item) === permissionRuleKey(rule))
          .map((item) => item.id)
        savedRef.current = savedRef.current.filter((item) => !ids.includes(item.id))
        pendingRef.current = pendingRef.current.then(
          () => Promise.all(ids.map((id) => callbacksRef.current.onRemoveSaved(id))).then(() => undefined),
          () => Promise.all(ids.map((id) => callbacksRef.current.onRemoveSaved(id))).then(() => undefined),
        )
        void pendingRef.current.catch(() => undefined)
        return true
      }
      const destination = editablePermissionDestination(rule.source)
      if (!destination) return false
      const scope = permissionScope(destination)
      if (!scope) return false
      const next = applyStodexPermissionUpdate(configRef.current[scope], {
        type: "removeRules",
        destination,
        behavior: rule.ruleBehavior,
        rules: [rule.ruleValue],
      })
      configRef.current = { ...configRef.current, [scope]: next }
      pendingRef.current = pendingRef.current.then(
        () => callbacksRef.current.onUpdateConfig(scope, { permission: readPermission(next) }),
        () => callbacksRef.current.onUpdateConfig(scope, { permission: readPermission(next) }),
      )
      void pendingRef.current.catch(() => undefined)
      return true
    },
  }))
  const [uninstallBoundary] = useState(() => installPermissionBoundary(boundary))
  useEffect(() => uninstallBoundary, [uninstallBoundary])
  useLayoutEffect(() => {
    configRef.current = { project, global }
    savedRef.current = saved
    store.setState((current) => ({
      ...current,
      toolPermissionContext: toClaudePermissionContext({
        project,
        global,
        saved,
        mode: current.toolPermissionContext.mode,
      }),
    }))
    setReady(true)
  }, [global, project, saved, store])

  if (!ready) return null
  return <PermissionRuleList onExit={onDone} />
}

export function toClaudePermissionContext({
  project,
  global,
  saved,
  mode = "default",
}: ClaudePermissionData & { mode?: ToolPermissionContext["mode"] }): ToolPermissionContext {
  const globalRules = readPermissionRules(global)
  const projectRules = readPermissionRules(project)
  const savedRules = saved.map((item) => ({
    behavior: "allow" as const,
    value: toClaudePermissionRuleValue(item.action, item.resource),
  }))
  const rules = (behavior: PermissionBehavior) => ({
    userSettings: globalRules
      .filter((rule) => rule.behavior === behavior && !isExternalDirectory(rule.value))
      .map((rule) => permissionRuleValueToString(rule.value)),
    localSettings: projectRules
      .filter((rule) => rule.behavior === behavior && !isExternalDirectory(rule.value))
      .map((rule) => permissionRuleValueToString(rule.value)),
    session: savedRules
      .filter((rule) => rule.behavior === behavior && !isExternalDirectory(rule.value))
      .map((rule) => permissionRuleValueToString(rule.value)),
  })
  const directories = [
    ...globalRules.map((rule) => ({ ...rule, source: "userSettings" as const })),
    ...projectRules.map((rule) => ({ ...rule, source: "localSettings" as const })),
    ...savedRules.map((rule) => ({ ...rule, source: "session" as const })),
  ].filter((rule) => rule.behavior === "allow" && isExternalDirectory(rule.value) && rule.value.ruleContent)
  const empty = getEmptyToolPermissionContext()
  return {
    ...empty,
    mode,
    alwaysAllowRules: rules("allow"),
    alwaysAskRules: rules("ask"),
    alwaysDenyRules: rules("deny"),
    additionalWorkingDirectories: new Map(
      directories.map((rule) => [
        workspaceDirectory(rule.value.ruleContent ?? ""),
        { path: workspaceDirectory(rule.value.ruleContent ?? ""), source: rule.source },
      ]),
    ),
  }
}

export function applyStodexPermissionUpdate(
  config: Record<string, unknown>,
  update: PermissionUpdate,
): Record<string, unknown> {
  if (update.type === "setMode") return config
  if (update.type === "addDirectories") {
    return update.directories.reduce(
      (current, directory) => setPermissionRule(current, "external_directory", path.join(directory, "*"), "allow"),
      config,
    )
  }
  if (update.type === "removeDirectories") {
    return update.directories.reduce(
      (current, directory) => removePermissionRule(current, "external_directory", path.join(directory, "*")),
      config,
    )
  }
  const cleared = update.type === "replaceRules" ? removePermissionBehavior(config, update.behavior) : config
  if (update.type === "removeRules") {
    return update.rules.reduce(
      (current, rule) => removePermissionRule(current, toStodexPermissionName(rule.toolName), rule.ruleContent ?? "*"),
      cleared,
    )
  }
  return update.rules.reduce(
    (current, rule) =>
      setPermissionRule(current, toStodexPermissionName(rule.toolName), rule.ruleContent ?? "*", update.behavior),
    cleared,
  )
}

function readPermissionRules(config: Record<string, unknown>) {
  const permission = readPermission(config)
  if (typeof permission === "string") {
    return isPermissionBehavior(permission)
      ? [{ behavior: permission, value: toClaudePermissionRuleValue("*", "*") }]
      : []
  }
  return Object.entries(permission).flatMap(([name, value]) => {
    if (isPermissionBehavior(value)) {
      return [{ behavior: value, value: toClaudePermissionRuleValue(name, "*") }]
    }
    if (!isRecord(value)) return []
    return Object.entries(value).flatMap(([pattern, behavior]) =>
      isPermissionBehavior(behavior) ? [{ behavior, value: toClaudePermissionRuleValue(name, pattern) }] : [],
    )
  })
}

function readPermission(config: Record<string, unknown>): string | Record<string, unknown> {
  const value = config.permission ?? config.permissions
  if (typeof value === "string") return value
  return isRecord(value) ? value : {}
}

function setPermissionRule(
  config: Record<string, unknown>,
  name: string,
  pattern: string,
  behavior: PermissionBehavior,
) {
  const permission = permissionRecord(readPermission(config))
  const value = Object.hasOwn(permission, name) ? permission[name] : undefined
  if (pattern === "*" && !isRecord(value)) return { ...config, permission: { ...permission, [name]: behavior } }
  const current = isRecord(value) ? value : isPermissionBehavior(value) ? { "*": value } : {}
  return {
    ...config,
    permission: {
      ...permission,
      [name]: { ...current, [pattern]: behavior },
    },
  }
}

function removePermissionRule(config: Record<string, unknown>, name: string, pattern: string) {
  const permission = permissionRecord(readPermission(config))
  const value = Object.hasOwn(permission, name) ? permission[name] : undefined
  if (pattern === "*" && !isRecord(value)) {
    const next = { ...permission }
    delete next[name]
    return { ...config, permission: next }
  }
  if (!isRecord(value)) return config
  const nested = { ...value }
  delete nested[pattern]
  if (Object.keys(nested).length > 0) return { ...config, permission: { ...permission, [name]: nested } }
  const next = { ...permission }
  delete next[name]
  return { ...config, permission: next }
}

function removePermissionBehavior(config: Record<string, unknown>, behavior: PermissionBehavior) {
  const permission = permissionRecord(readPermission(config))
  const next = Object.entries(permission).reduce<Record<string, unknown>>((result, [name, value]) => {
    if (value === behavior) return result
    if (!isRecord(value)) return { ...result, [name]: value }
    const nested = Object.fromEntries(Object.entries(value).filter(([, action]) => action !== behavior))
    return Object.keys(nested).length === 0 ? result : { ...result, [name]: nested }
  }, {})
  return { ...config, permission: next }
}

function permissionRecord(permission: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof permission !== "string") return { ...permission }
  return isPermissionBehavior(permission) ? { "*": permission } : {}
}

function toClaudePermissionRuleValue(name: string, pattern: string): PermissionRuleValue {
  return {
    toolName: toClaudePermissionName(name),
    ...(pattern === "*" ? {} : { ruleContent: pattern }),
  }
}

function toClaudePermissionName(name: string) {
  const names: Record<string, string> = {
    task: "Agent",
    question: "AskUserQuestion",
    bash: "Bash",
    edit: "Edit",
    plan_exit: "ExitPlanMode",
    glob: "Glob",
    grep: "Grep",
    task_stop: "KillShell",
    notebook_edit: "NotebookEdit",
    read: "Read",
    skill: "Skill",
    todowrite: "TodoWrite",
    webfetch: "WebFetch",
    websearch: "WebSearch",
    write: "Write",
  }
  return Object.hasOwn(names, name) ? names[name] : name
}

function toStodexPermissionName(name: string) {
  const names: Record<string, string> = {
    Agent: "task",
    AskUserQuestion: "question",
    Bash: "bash",
    Edit: "edit",
    ExitPlanMode: "plan_exit",
    Glob: "glob",
    Grep: "grep",
    KillShell: "task_stop",
    NotebookEdit: "notebook_edit",
    Read: "read",
    Skill: "skill",
    TodoWrite: "todowrite",
    WebFetch: "webfetch",
    WebSearch: "websearch",
    Write: "write",
  }
  return Object.hasOwn(names, name) ? names[name] : name
}

function permissionScope(source: PermissionUpdate["destination"] | PermissionRule["source"]) {
  if (source === "userSettings") return "global" as const
  if (source === "projectSettings" || source === "localSettings") return "project" as const
}

function editablePermissionDestination(source: PermissionRule["source"]) {
  if (source === "userSettings" || source === "projectSettings" || source === "localSettings") return source
}

function isExternalDirectory(value: PermissionRuleValue) {
  return value.toolName === "external_directory"
}

function workspaceDirectory(pattern: string) {
  return pattern.replace(/[\\/]\*$/, "")
}

function permissionSavedRuleKey(item: PermissionSavedInfo) {
  return `allow:${permissionRuleValueToString(toClaudePermissionRuleValue(item.action, item.resource))}`
}

function permissionRuleKey(rule: PermissionRule) {
  return `${rule.ruleBehavior}:${permissionRuleValueToString(rule.ruleValue)}`
}

function isPermissionBehavior(value: unknown): value is PermissionBehavior {
  return value === "allow" || value === "ask" || value === "deny"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
