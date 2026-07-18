import fs from "fs"
import path from "path"
import {
  coordinatorSessionJob,
  coordinatorSessionScope,
  readTaskGraph,
  resolveCoordinatorExecution,
  type CoordinatorExecution,
} from "./coordinator-state"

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
  if (input.access === "read") {
    if (scope?.role === "worker") {
      // 任务 prompt 的「上游产物」通路：worker 可读直接依赖任务的产物目录（scratch 除外），写仍限自己 attempt。
      if (workerDependencyRead(execution, scope, target)) return
      assertWorkerAttemptAccess(project, input.session_id, scope, target)
      return
    }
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
  if (scope && scope.role !== "worker") {
    throw new Error(`Coordinator ${scope.role} session is read-only inside its execution directory`)
  }
  if (scope?.role === "worker") assertWorkerAttemptAccess(project, input.session_id, scope, target)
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
  const job = execution ? coordinatorSessionJob(projectDirectory, sessionID) : null
  const attempt =
    execution &&
    scope?.role === "worker" &&
    job?.role === "worker" &&
    job.artifact_revision &&
    ["claimed", "running"].includes(job.status) &&
    scope.execution_id === execution.id &&
    scope.task_id === job.task_id &&
    scope.artifact_revision === job.artifact_revision
      ? path.join(execution.directory, "artifacts", job.task_id, "attempts", job.artifact_revision)
      : undefined
  const resolvedCwd = path.resolve(cwd)
  if (contains(executionRoot, resolvedCwd) && (!attempt || !contains(attempt, resolvedCwd))) {
    throw new Error("Shell execution is disabled outside the coordinator worker's assigned attempt")
  }
  if (attempt && contains(attempt, resolvedCwd)) assertNoSymlinkTraversal(attempt, resolvedCwd)

  const normalized = command.replaceAll("\\", "/").toLowerCase()
  const relative = path.relative(projectDirectory, executionRoot).replaceAll("\\", "/").toLowerCase()
  const absolute = executionRoot.replaceAll("\\", "/").toLowerCase()
  const allowed = attempt
    ? normalized
        .replaceAll(attempt.replaceAll("\\", "/").toLowerCase(), "")
        .replaceAll(path.relative(projectDirectory, attempt).replaceAll("\\", "/").toLowerCase(), "")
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

function workerDependencyRead(
  execution: CoordinatorExecution,
  scope: NonNullable<ReturnType<typeof coordinatorSessionScope>>,
  target: string,
) {
  if (!scope.task_id) return false
  const graph = readTaskGraph(execution)
  const dependencies = graph?.tasks.find((task) => task.id === scope.task_id)?.dependencies ?? []
  for (const dependency of dependencies) {
    const dependencyID = typeof dependency === "string" ? dependency : dependency.task_id
    if (!dependencyID) continue
    const root = path.join(execution.directory, "artifacts", dependencyID)
    if (!contains(root, target)) continue
    const parts = path.relative(root, target).split(path.sep).filter(Boolean)
    return !parts.includes("scratch")
  }
  return false
}

function assertWorkerAttemptAccess(
  projectDirectory: string,
  sessionID: string,
  scope: NonNullable<ReturnType<typeof coordinatorSessionScope>>,
  target: string,
) {
  const job = coordinatorSessionJob(projectDirectory, sessionID)
  if (!job) throw new Error("Coordinator worker has no active durable job")
  if (scope.task_id !== job.task_id || scope.artifact_revision !== job.artifact_revision) {
    throw new Error("Coordinator worker scope does not match its durable job")
  }
  if (job.role !== "worker" || !job.artifact_revision || !["claimed", "running"].includes(job.status)) {
    throw new Error(`Coordinator ${job.role} session is read-only inside its execution directory`)
  }
  const execution = resolveCoordinatorExecution(projectDirectory, sessionID)
  if (!execution) throw new Error("Coordinator worker has no active execution")
  const attempt = path.join(execution.directory, "artifacts", job.task_id, "attempts", job.artifact_revision)
  if (!contains(attempt, target)) {
    throw new Error("Coordinator worker may access only its assigned attempt directory")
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
