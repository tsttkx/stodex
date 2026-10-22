import fs from "fs"
import path from "path"
import { coordinatorSessionScope, resolveCoordinatorExecution } from "./coordinator-state"

/** Keep tools' automatic temporary files in the already authorized execution. */
export function coordinatorTaskScratch(projectDirectory: string, sessionID: string) {
  if (!fs.existsSync(path.join(projectDirectory, ".stodex", "local", "coordinator.sqlite"))) return
  const scope = coordinatorSessionScope(projectDirectory, sessionID)
  if (!scope?.task_id || (scope.role !== "worker" && scope.role !== "reviewer")) return
  const execution = resolveCoordinatorExecution(projectDirectory, sessionID)
  if (!execution || execution.id !== scope.execution_id) throw new Error("Coordinator scratch scope mismatch")
  const root = path.join(execution.directory, "artifacts", scope.task_id)
  const target = path.join(root, "scratch")
  if (!contains(path.join(execution.directory, "artifacts"), root) || path.basename(root) !== scope.task_id) throw new Error("Invalid scratch task ID")
  assertCoordinatorPathAccess({ project_directory: projectDirectory, session_id: sessionID, target, access: "write" })
  fs.mkdirSync(target, { recursive: true })
  return target
}

export function assertCoordinatorPathAccess(input: {
  project_directory: string
  session_id: string
  target: string
  access: "read" | "write"
}) {
  const project = path.resolve(input.project_directory)
  const target = path.resolve(input.target)
  const executions = path.join(project, ".stodex", "executions")
  if (!contains(executions, target)) return
  const execution = resolveCoordinatorExecution(project, input.session_id)
  if (!execution || !contains(execution.directory, target)) {
    throw new Error("Coordinator execution boundary denied access to another or unbound execution")
  }
  assertNoSymlinkTraversal(execution.directory, target)
  const scope = coordinatorSessionScope(project, input.session_id)
  if (scope && scope.execution_id !== execution.id) {
    throw new Error("Coordinator session scope does not match its active execution")
  }
  // worker / reviewer 在自己执行实例内读/写全放开（上游产物、别的任务、scratch 随便读；reviewer 可真跑
  // 产物验证）。只保留跨执行隔离（上面已拦）与 symlink 防护 + 产物哈希审计兜底，不再限制到单个 attempt。
  if (scope?.role === "worker" || scope?.role === "reviewer") return
  if (input.access === "read") return
  if (scope?.role === "intake") {
    if (!contains(path.join(execution.directory, "plan"), target)) {
      throw new Error("Coordinator intake may write only the execution plan directory")
    }
    return
  }
  if (scope?.role === "architect") {
    const plan = path.join(execution.directory, "plan")
    if (!contains(plan, target)) throw new Error("Coordinator architect may write only the execution plan directory")
    if (path.relative(path.join(plan, "manifest.json"), target) === "") {
      throw new Error("Coordinator architect may not modify the Intake-owned plan/manifest.json")
    }
    return
  }
  if (scope) {
    throw new Error(`Coordinator ${scope.role} session is read-only inside its execution directory`)
  }
}

export function canReadCoordinatorPath(projectDirectory: string, sessionID: string, target: string) {
  try {
    assertCoordinatorPathAccess({
      project_directory: projectDirectory,
      session_id: sessionID,
      target,
      access: "read",
    })
    return true
  } catch {
    return false
  }
}

export function assertCoordinatorShellAccess(
  projectDirectory: string,
  sessionID: string,
  command: string,
  cwd: string,
) {
  const executionRoot = path.join(path.resolve(projectDirectory), ".stodex", "executions")
  const execution = fs.existsSync(path.join(projectDirectory, ".stodex", "local", "coordinator.sqlite"))
    ? resolveCoordinatorExecution(projectDirectory, sessionID)
    : null
  const scope = execution ? coordinatorSessionScope(projectDirectory, sessionID) : null
  // worker / reviewer 可在自己执行实例的任意目录内跑 shell、并在命令里引用本执行实例产物路径
  // （worker 读上游/复制/验证；reviewer import/pytest 真跑产物核查）。
  const selfRoot =
    execution && (scope?.role === "worker" || scope?.role === "reviewer") && scope.execution_id === execution.id
      ? execution.directory
      : undefined
  const resolvedCwd = path.resolve(cwd)
  if (contains(executionRoot, resolvedCwd) && (!selfRoot || !contains(selfRoot, resolvedCwd))) {
    throw new Error("Shell execution is disabled outside the coordinator session's own execution directory")
  }
  if (selfRoot && contains(selfRoot, resolvedCwd)) assertNoSymlinkTraversal(selfRoot, resolvedCwd)

  const normalized = command.replaceAll("\\", "/").toLowerCase()
  const relative = path.relative(projectDirectory, executionRoot).replaceAll("\\", "/").toLowerCase()
  const absolute = executionRoot.replaceAll("\\", "/").toLowerCase()
  // 剥掉对自己执行实例的引用后再判定，仍拦截跨执行实例（另一个 exe_）与 .stodex/local 数据库路径。
  const allowed = selfRoot
    ? [selfRoot, path.relative(projectDirectory, selfRoot)].reduce((text, root) => {
        const base = root.replaceAll("\\", "/").toLowerCase()
        const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        return text.replace(new RegExp(`${escaped}(?=/|[\\s'";)|<>]|$)(?:/[^\\s'";)|<>]*)?`, "g"), (reference) => {
          const resolved = path.posix.normalize(reference)
          return resolved === base || resolved.startsWith(`${base}/`) ? "" : reference
        })
      }, normalized)
    : normalized
  if (
    allowed.includes(relative) ||
    allowed.includes(absolute) ||
    allowed.includes(".stodex/executions") ||
    (execution && allowed.includes(".stodex"))
  ) {
    throw new Error(
      `Shell access to coordinator execution artifacts is disabled${execution ? ` for ${execution.id}` : ""}; use guarded file tools`,
    )
  }
}

function contains(parent: string, target: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(target))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function assertNoSymlinkTraversal(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  const parts = relative.split(path.sep).filter(Boolean)
  parts.reduce((current, part) => {
    const next = path.join(current, part)
    if (fs.existsSync(next) && fs.lstatSync(next).isSymbolicLink()) {
      throw new Error("Coordinator paths may not traverse symbolic links")
    }
    return next
  }, path.resolve(root))
}
