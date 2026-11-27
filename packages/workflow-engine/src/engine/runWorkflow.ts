import { readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { WORKFLOW_DIR_NAME } from '../constants.js'
import type { HostHandle, WorkflowPorts } from '../ports.js'
import type { JournalEntry, WorkflowRunResult } from '../types.js'
import { createEngineContext } from './context.js'
import { WorkflowAbortedError, WorkflowError } from './errors.js'
import { makeHooks, type SubWorkflowRunner } from './hooks.js'
import { resolveNamedWorkflow } from './namedWorkflows.js'
import { parseScript, type ParsedScript } from './script.js'
import { containsPath } from './paths.js'

export type RunWorkflowOptions = {
  /** Already-resolved script source code. */
  script: string
  args?: unknown
  runId: string
  workflowName?: string
  description?: string
  ports: WorkflowPorts
  host: HostHandle
  signal: AbortSignal
  cwd: string
  budgetTotal: number | null
  /** Concurrency slots for a single run; undefined → DEFAULT_MAX_CONCURRENCY. */
  maxConcurrency?: number
  /** resume: when true, load the existing journal and replay. */
  resume?: boolean
  /** Whether the script source hash changed on resume. When true, ignore the journal and re-run everything. */
  scriptChanged?: boolean
  /** Present only for trusted visual launches. Sub-workflow scripts do not inherit it. */
  http?: (key: string, request: unknown, signal: AbortSignal) => Promise<unknown>
  media?: (key: string, request: unknown, signal: AbortSignal) => Promise<unknown>
}

export async function runWorkflow(
  opts: RunWorkflowOptions,
): Promise<WorkflowRunResult> {
  const { ports } = opts

  let parsed: ParsedScript | undefined
  let ctx: ReturnType<typeof createEngineContext>
  let started = false
  const controller = new AbortController()
  const emitStarted = () => {
    const meta = parsed?.meta ?? null
    const workflowName = meta?.name ?? opts.workflowName ?? 'workflow'
    started = true
    ports.progressEmitter.emit({
      type: 'run_started',
      runId: opts.runId,
      workflowName,
      meta:
        opts.description === undefined
          ? meta
          : { ...meta, name: workflowName, description: opts.description },
    })
    return workflowName
  }
  let journal: JournalEntry[] = []
  let journalInvalidated = false
  let spentOutputTokens = 0
  try {
    parsed = parseScript(opts.script)
    // Starting an attempt resets prior progress even when loading its journal fails.
    const workflowName = emitStarted()
    if (opts.resume && !opts.scriptChanged) {
      journal = await ports.journalStore.read(opts.runId)
    } else if (opts.scriptChanged) {
      await ports.journalStore.truncate(opts.runId)
      journalInvalidated = true
    }
    if (opts.resume || opts.scriptChanged) spentOutputTokens = await ports.journalStore.readOutputTokens(opts.runId)
    ctx = createEngineContext({
      ports,
      host: opts.host,
      signal: AbortSignal.any([opts.signal, controller.signal]),
      runId: opts.runId,
      workflowName,
      cwd: opts.cwd,
      budgetTotal: opts.budgetTotal,
      maxConcurrency: opts.maxConcurrency,
      journal,
      spentOutputTokens,
    })
    if (journalInvalidated) ctx.journalInvalidated = true
  } catch (e) {
    if (!started) emitStarted()
    const error = (e as Error).message
    ports.progressEmitter.emit({
      type: 'run_done',
      runId: opts.runId,
      status: 'failed',
      error,
    })
    return { status: 'failed', error }
  }

  // Sub-workflows share resources, while nesting depth remains local to each concurrent call chain.
  const runSubWorkflow: SubWorkflowRunner = async (sub, depth) => {
    const script = await resolveSubScript(sub, opts.cwd)
    let subParsed: ParsedScript
    try {
      subParsed = parseScript(script)
    } catch (e) {
      throw new WorkflowError(
        `Sub-workflow script error: ${(e as Error).message}`,
      )
    }
    const subHooks = makeHooks(ctx, runSubWorkflow, depth)
    return subParsed.execute(
      subHooks,
      sub.args,
      ctx.resources.budget,
      ctx.signal,
    )
  }

  const hooks = makeHooks(ctx, runSubWorkflow)
  for (const kind of ["http", "media"] as const) {
    const dispatch = opts[kind]
    if (!dispatch) continue
    hooks[kind] = (key, request) => {
      const operation = (async () => {
        await ports.taskRegistrar.waitUntilResumed?.(opts.runId, ctx.signal)
        const release = await ctx.resources.semaphore.acquire(ctx.signal)
        try {
          await ports.taskRegistrar.waitUntilResumed?.(opts.runId, ctx.signal)
          return await dispatch(key, request, ctx.signal)
        } finally {
          release()
        }
      })()
      ctx.resources.pendingOperations.add(operation)
      const settled = () => ctx.resources.pendingOperations.delete(operation)
      void operation.then(settled, settled)
      return operation
    }
  }

  // hook.phase only emits phase_done for the previous phase when switching phases; when the script ends,
  // currentPhase is the last phase, and there is no subsequent phase() to trigger its phase_done → the left pane of the UI
  // would stay running forever (the agent list already shows ✓ done). Emit one before the terminal state — shared by all paths.
  const emitTerminalPhaseDone = (): void => {
    if (!ctx.currentPhase) return
    ports.progressEmitter.emit({
      type: 'phase_done',
      runId: opts.runId,
      phase: ctx.currentPhase,
    })
  }

  let result: WorkflowRunResult
  try {
    const returnValue = await parsed.execute(
      hooks,
      opts.args,
      ctx.resources.budget,
      ctx.signal,
    )
    await ports.taskRegistrar.waitUntilResumed?.(opts.runId, ctx.signal)
    result = { status: 'completed', returnValue }
  } catch (e) {
    controller.abort()
    if (e instanceof WorkflowAbortedError) {
      result = { status: 'killed' }
    } else {
      result = { status: 'failed', error: (e as Error).message }
    }
  }
  // Host operations outlive the script worker; retain ownership until cancellation settles.
  while (ctx.resources.pendingOperations.size > 0) {
    await Promise.allSettled([...ctx.resources.pendingOperations])
  }
  emitTerminalPhaseDone()
  ports.progressEmitter.emit({
    type: 'run_done',
    runId: opts.runId,
    ...result,
  })
  return result
}

async function resolveSubScript(
  sub: { name?: string; scriptPath?: string; script?: string },
  cwd: string,
): Promise<string> {
  if (sub.script) return sub.script
  if (sub.scriptPath) {
    const scriptPath = resolve(cwd, sub.scriptPath)
    if (!containsPath(cwd, scriptPath)) {
      throw new WorkflowError(`Sub-workflow script is outside the project: ${sub.scriptPath}`)
    }
    const canonical = await realpath(scriptPath)
    if (!containsPath(await realpath(cwd), canonical)) {
      throw new WorkflowError(`Sub-workflow script is outside the project: ${sub.scriptPath}`)
    }
    return readFile(canonical, 'utf-8')
  }
  if (sub.name) {
    const found = await resolveNamedWorkflow(
      join(cwd, WORKFLOW_DIR_NAME),
      sub.name,
      cwd,
    )
    if (!found) throw new WorkflowError(`Sub-workflow "${sub.name}" not found`)
    return found.content
  }
  throw new WorkflowError('workflow() requires name or scriptPath')
}
