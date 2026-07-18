import fs from "fs"
import path from "path"
import { coordinatorSessionScope, resolveCoordinatorExecution } from "./coordinator-state"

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
  // worker 在自己执行实例内读/写全放开（上游产物、别的任务、scratch 随便读；写自己 attempt 提交、
  // 也可写自己 scratch）。只保留跨执行隔离（上面已拦）与 symlink 防护，不再限制到单个 attempt。
  if (scope?.role === "worker") return
  if (input.access === "read") {
    if (scope?.role === "reviewer") {
      if (!scope.task_id || !scope.artifact_revision) {
        throw new Error("Coordinator reviewer has no assigned attempt")
      }
      const attempt = path.join(execution.directory, "artifacts", scope.task_id, "attempts", scope.artifact_revision)
      if (!contains(attempt, target) || contains(path.join(attempt, "scratch"), target)) {
        throw new Error("Coordinator reviewer may read only formal files from its assigned attempt")
      }
      const relative = path.relative(attempt, target)
      const formal = ["deliverables", "evidence"].some((name) => contains(path.join(attempt, name), target))
      const legacyRootFile = !relative.includes(path.sep)
      if (relative && !formal && !legacyRootFile) {
        throw new Error("Coordinator reviewer may read only formal files from its assigned attempt")
      }
    }
    return
  }
  if (scope?.role === "intake" || scope?.role === "architect") {
    if (!contains(path.join(execution.directory, "plan"), target)) {
      throw new Error(`Coordinator ${scope.role} may write only the execution plan directory`)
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
  // worker 可在自己执行实例的任意目录内跑 shell、并在命令里引用本执行实例的产物路径（读上游、复制、验证）。
  const workerRoot =
    execution && scope?.role === "worker" && scope.execution_id === execution.id ? execution.directory : undefined
  const resolvedCwd = path.resolve(cwd)
  if (contains(executionRoot, resolvedCwd) && (!workerRoot || !contains(workerRoot, resolvedCwd))) {
    throw new Error("Shell execution is disabled outside the coordinator worker's own execution directory")
  }
  if (workerRoot && contains(workerRoot, resolvedCwd)) assertNoSymlinkTraversal(workerRoot, resolvedCwd)

  const normalized = command.replaceAll("\\", "/").toLowerCase()
  const relative = path.relative(projectDirectory, executionRoot).replaceAll("\\", "/").toLowerCase()
  const absolute = executionRoot.replaceAll("\\", "/").toLowerCase()
  // 剥掉对自己执行实例的引用后再判定，仍拦截跨执行实例（另一个 exe_）与 .stodex/local 数据库路径。
  const allowed = workerRoot
    ? normalized
        .replaceAll(workerRoot.replaceAll("\\", "/").toLowerCase(), "")
        .replaceAll(path.relative(projectDirectory, workerRoot).replaceAll("\\", "/").toLowerCase(), "")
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
