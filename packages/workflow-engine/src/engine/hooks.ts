import { MAX_ITEMS_PER_CALL, MAX_TOTAL_AGENTS } from '../constants.js'
import type {
  AgentProgressUpdate,
  AgentRunMetadata,
  AgentRunParams,
  AgentRunResult,
  JournalEntry,
  ProgressEvent,
} from '../types.js'
import type { EngineContext } from './context.js'
import type { BudgetReservation } from './budget.js'
import { WorkflowAbortedError, WorkflowError } from './errors.js'
import { agentCallKey } from './journal.js'
import type { WorkflowHooks } from './script.js'

/** Sub-workflow executor for the workflow() hook (injected by runWorkflow to avoid circular dependencies). */
export type SubWorkflowRunner = (opts: {
  name?: string
  scriptPath?: string
  script?: string
  args?: unknown
}, depth: number) => Promise<unknown>

type HookProgressInit =
  | { type: 'phase_started'; phase: string }
  | { type: 'phase_done'; phase: string }
  | { type: 'agent_started'; agentId: number; label?: string; phase?: string; agentType?: string }
  | {
      type: 'agent_done'
      traceAddress?: string
      agentId: number
      label?: string
      phase?: string
      agentType?: string
      result: AgentRunResult
    }
  | {
      type: 'agent_progress'
      agentId: number
      label?: string
      phase?: string
      agentType?: string
      tokenCount: number
      toolCount: number
      sessionId?: string
      model?: string
    }
  | { type: 'log'; message: string }

export function makeHooks(
  ctx: EngineContext,
  runSubWorkflow: SubWorkflowRunner,
  depth = ctx.resources.depth,
): WorkflowHooks {
  // All progress events auto-inject runId so the adapter can route them to the corresponding task (multiple concurrent workflows)
  const emit = (init: HookProgressInit): void => {
    ctx.ports.progressEmitter.emit({
      runId: ctx.runId,
      ...init,
    } as ProgressEvent)
  }

  const agent: WorkflowHooks['agent'] = async (prompt, opts = {}) => {
    await ctx.ports.taskRegistrar.waitUntilResumed?.(ctx.runId, ctx.signal)
    const r = ctx.resources
    if (r.agentCountBox.value >= MAX_TOTAL_AGENTS) {
      throw new WorkflowError(
        `workflow exceeds total agent cap (${MAX_TOTAL_AGENTS})`,
      )
    }

    // Assign a unique id to each agent() call (including journal hits); stamp started/done so the reducer can associate them precisely
    const agentId = r.agentIdSeq.value++

    const { traceAddress, ...options } = opts
    const params: AgentRunParams = { prompt, ...options }
    const key = agentCallKey(prompt, params)
    const trace = typeof traceAddress === "string" ? { traceAddress } : {}
    const label = opts.label as string | undefined
    const phase =
      (opts.phase as string | undefined) ?? ctx.currentPhase ?? undefined
    const agentType = params.agentType

    // A killed parallel call can leave a hole before completed siblings. Array positions are not call identities.
    const previous = ctx.journalInvalidated ? undefined : ctx.journal.find(entry => entry.seq === agentId)
    const cached = previous?.key === key ? previous : undefined
    if (cached) {
      // Explicit resume retries failures, but preserves successful work and intentional stops.
      if (cached.result.kind !== 'dead' || cached.result.reason === 'stopped') {
        // Replayed agents still belong to this run; resume must not grant another full cap.
        r.agentCountBox.value++
        emit({
          type: 'agent_done', ...trace,
          agentId,
          label,
          phase,
          agentType,
          result: cached.result,
        })
        return resultToOutput(cached.result, label ?? `#${agentId}`)
      }
    }
    if (previous && !cached) {
      // Divergence: discard subsequent journal entries; everything from here on runs live
      ctx.journalInvalidated = true
      ctx.journal = ctx.journal.filter(entry => entry.seq < agentId)
      ctx.journalRewrite = ctx.ports.journalStore.truncate(ctx.runId, ctx.journal)
    }

    // Concurrent calls must not append while truncation is still replacing the replay prefix.
    await ctx.journalRewrite

    let release: () => void
    let reservation: BudgetReservation | undefined
    let consumedOutputTokens = 0
    let committed = false
    const metadata: AgentRunMetadata = {}
    const rememberMetadata = (update: AgentRunMetadata) => {
      if (update.sessionId !== undefined) metadata.sessionId = update.sessionId
      if (update.model !== undefined) metadata.model = update.model
      if (update.tokenCount !== undefined) metadata.tokenCount = update.tokenCount
      if (update.toolCount !== undefined) metadata.toolCount = update.toolCount
    }
    if (cached && cached.result.kind !== 'skipped') rememberMetadata(cached.result)
    const recordResult = async (result: AgentRunResult) => {
      const entry: JournalEntry = { key, seq: agentId, result }
      const index = ctx.journal.findIndex(entry => entry.seq === agentId)
      if (index < 0) ctx.journal.push(entry)
      if (index >= 0) ctx.journal[index] = entry
      // A later call can diverge while this cached failure is being retried.
      await ctx.journalRewrite
      await ctx.ports.journalStore.append(ctx.runId, entry)
      committed = true
    }
    try {
      release = await ctx.resources.semaphore.acquire(ctx.signal)
    } catch {
      // Queued wait during abort: the semaphore already removed the waiter and did not consume a permit
      throw new WorkflowAbortedError()
    }
    try {
      await ctx.ports.taskRegistrar.waitUntilResumed?.(ctx.runId, ctx.signal)
      if (ctx.signal.aborted) throw new WorkflowAbortedError()
      const pending = ctx.ports.taskRegistrar.pendingAction(ctx.runId)
      if (pending?.kind === 'skip') {
        const result: AgentRunResult = { kind: 'skipped' }
        emit({ type: 'agent_done', ...trace, agentId, label, phase, agentType, result })
        return null
      }

      if (r.agentCountBox.value >= MAX_TOTAL_AGENTS) {
        throw new WorkflowError(`workflow exceeds total agent cap (${MAX_TOTAL_AGENTS})`)
      }
      // An explicit node cap applies across recovery attempts even when the
      // workflow has no shared cap. Uncapped nodes stay uncapped on recovery.
      const remaining = params.maxTokens === undefined ? undefined
        : params.maxTokens - (cached ? resultOutputTokens(cached.result) : 0)
      if (remaining !== undefined && remaining <= 0)
        throw new WorkflowError(`Workflow agent output token budget exhausted (${params.maxTokens} tokens) before completing its response.`)
      reservation = r.budget.reserve(remaining)
      ctx.resources.agentCountBox.value++
      emit({ type: 'agent_started', agentId, label, phase, agentType })
      const registry = ctx.ports.agentAdapterRegistry
      // onProgress closure: the backend loop accumulates token/tool counts -> emits an agent_progress event (carrying agentId for association)
      const onProgress = (update: AgentProgressUpdate): void => {
        rememberMetadata(update)
        emit({ type: 'agent_progress', agentId, label, phase, agentType, ...update })
      }
      // Inject agent-level AbortController register/unregister: the backend creates the controller then calls
      // registerAgentAbort to inject ports-layer bindings; service.kill(runId, agentId) uses this to
      // precisely abort a single agent. When the registry is absent (agentRunner fallback path), there is no backend middle layer,
      // and agentAbortControllers at the ports layer is always empty — single-agent kill degrades to a no-op on this path.
      const adapterCtx = registry
        ? {
            host: ctx.host,
            signal: ctx.signal,
            runId: ctx.runId,
            agentId,
            onProgress,
            ...(ctx.ports.taskRegistrar.registerAgentAbort
              ? {
                  registerAgentAbort: (
                    id: number,
                    ac: AbortController,
                  ): void => {
                    ctx.ports.taskRegistrar.registerAgentAbort?.(
                      ctx.runId,
                      id,
                      ac,
                    )
                  },
                }
              : {}),
            ...(ctx.ports.taskRegistrar.unregisterAgentAbort
              ? {
                  unregisterAgentAbort: (id: number): void => {
                    ctx.ports.taskRegistrar.unregisterAgentAbort?.(
                      ctx.runId,
                      id,
                    )
                  },
                }
              : {}),
          }
        : null
      // resolve is outside the try: configuration errors (e.g. AdapterNotFoundError) propagate directly without retry —
      // this is a workflow configuration problem, not a transient backend failure; retrying is meaningless and would mask the bug.
      const adapter = registry ? registry.resolve(params) : null
      const invokeBackend = async (): Promise<AgentRunResult> => {
        await ctx.ports.taskRegistrar.waitUntilResumed?.(ctx.runId, ctx.signal)
        const maxTokens = reservation!.maxTokens === undefined
          ? params.maxTokens
          : Math.max(1, reservation!.maxTokens - consumedOutputTokens)
        const backendParams = maxTokens === undefined ? params : { ...params, maxTokens }
        let result: AgentRunResult
        try {
          result = adapter
            ? await adapter.run(backendParams, adapterCtx!)
            : await ctx.ports.agentRunner.runAgentToResult(backendParams, ctx.host)
        } catch (error) {
          if (error instanceof WorkflowAbortedError) throw error
          result = {
            kind: 'dead',
            reason: 'runagent-threw',
            detail: error instanceof Error ? error.message : String(error),
          }
        }
        consumedOutputTokens += resultOutputTokens(result)
        if (result.kind === 'skipped') return result
        rememberMetadata(result)
        return { ...result, ...metadata }
      }

      // Auto-retry once on failure: dead (terminal API error after retries) or a non-abort throw
      // both get one retry chance; WorkflowAbortedError (kill) is not retried — it is the user's intent.
      // If retry still fails: dead stays dead; a throw degrades to dead. Direct agent() calls propagate the terminal
      // failure, while parallel/pipeline preserve their per-item null-on-error contract.
      // Retries receive only the unconsumed reservation, and known output from every attempt is charged once.
      // dead.reason is passed through to the log: no-structured-output (the agent's final text block did not produce plain-object JSON)
      // is a high-frequency cause of death; logging detail lets you immediately see what the agent last said.
      // detail is wrapped with String() defensively: old journals or third-party adapters may write non-strings (corrupted data),
      // and calling .slice directly would throw a TypeError that pierces the logging path.
      let result = await invokeBackend()
      if (
        result.kind === 'dead' &&
        result.reason !== 'stopped' &&
        result.reason !== 'output-verification' &&
        (reservation.maxTokens === undefined || consumedOutputTokens < reservation.maxTokens)
      ) {
        const detailStr = typeof result.detail === 'string' ? result.detail : ''
        ctx.ports.logger.warn?.(
          `agent "${label ?? `#${agentId}`}" returned dead` +
            (result.reason ? ` (${result.reason})` : '') +
            (detailStr ? `: ${detailStr.slice(0, 150)}` : '') +
            '; retrying once',
        )
        result = await invokeBackend()
      }
      result = withCumulativeUsage(result, consumedOutputTokens + (cached ? resultOutputTokens(cached.result) : 0))
      try {
        if (consumedOutputTokens > 0 || result.kind === 'ok') reservation.settle(consumedOutputTokens)
        emit({ type: 'agent_done', ...trace, agentId, label, phase, agentType, result })
      } finally {
        // Settlement must charge memory synchronously, while overruns must still reach the durable journal.
        await recordResult(result)
      }
      await ctx.ports.taskRegistrar.waitUntilResumed?.(ctx.runId, ctx.signal)
      return resultToOutput(result, label ?? `#${agentId}`)
    } catch (error) {
      if (error instanceof WorkflowAbortedError && reservation && !committed) {
        consumedOutputTokens += Math.max(0, error.outputTokens)
        if (error.metadata) rememberMetadata(error.metadata)
        // Whole-run cancellation is retryable on explicit resume, unlike an individually stopped agent.
        try {
          reservation.settle(consumedOutputTokens)
        } finally {
          await recordResult(withCumulativeUsage({
            kind: 'dead', reason: 'runagent-threw', detail: error.message, ...metadata,
          }, consumedOutputTokens + (cached ? resultOutputTokens(cached.result) : 0)))
        }
      }
      throw error
    } finally {
      reservation?.release()
      release()
    }
  }

  const parallel: WorkflowHooks['parallel'] = async thunks => {
    if (thunks.length > MAX_ITEMS_PER_CALL) {
      throw new WorkflowError(
        `parallel exceeds the per-call items cap (${MAX_ITEMS_PER_CALL})`,
      )
    }
    return Promise.all(
      thunks.map(async (t, i) => {
        try {
          return await t()
        } catch (e) {
          // The "null on error" contract is unchanged, but it should log — otherwise the workflow author cannot locate why an agent failed
          ctx.ports.logger.warn?.(
            `parallel thunk #${i} failed: ${(e as Error).message}`,
          )
          return null
        }
      }),
    )
  }

  const pipeline: WorkflowHooks['pipeline'] = async <T, R>(
    items: readonly T[],
    ...stages: Array<
      (prev: unknown, item: T, index: number) => Promise<unknown>
    >
  ): Promise<Array<R | null>> => {
    if (items.length > MAX_ITEMS_PER_CALL) {
      throw new WorkflowError(
        `pipeline exceeds the per-call items cap (${MAX_ITEMS_PER_CALL})`,
      )
    }
    return Promise.all(
      items.map(async (item, index): Promise<R | null> => {
        try {
          let prev: unknown = item
          for (const stage of stages) {
            prev = await stage(prev, item, index)
          }
          return prev as R
        } catch (e) {
          ctx.ports.logger.warn?.(
            `pipeline item #${index} failed: ${(e as Error).message}`,
          )
          return null
        }
      }),
    )
  }

  const phase: WorkflowHooks['phase'] = title => {
    if (ctx.currentPhase) {
      emit({ type: 'phase_done', phase: ctx.currentPhase })
    }
    ctx.currentPhase = title
    emit({ type: 'phase_started', phase: title })
  }

  const log: WorkflowHooks['log'] = message => {
    emit({ type: 'log', message })
  }

  const workflow: WorkflowHooks['workflow'] = async (nameOrRef, args) => {
    if (depth >= 1) {
      throw new WorkflowError('workflow() nesting allows only one level')
    }
    const sub: Parameters<SubWorkflowRunner>[0] =
      typeof nameOrRef === 'string'
        ? { name: nameOrRef }
        : { scriptPath: nameOrRef.scriptPath }
    return runSubWorkflow({ ...sub, args }, depth + 1)
  }

  const track = <Args extends unknown[]>(operation: (...args: Args) => Promise<unknown>) =>
    (...args: Args) => {
      const pending = operation(...args)
      ctx.resources.pendingOperations.add(pending)
      void pending.then(
        () => ctx.resources.pendingOperations.delete(pending),
        () => ctx.resources.pendingOperations.delete(pending),
      )
      return pending
    }
  return { agent: track(agent), parallel, pipeline, phase, log, workflow: track(workflow) }
}

function resultToOutput(result: AgentRunResult, label: string): unknown {
  if (result.kind === 'ok') return result.output
  if (result.kind === 'skipped') return null
  if (result.reason === 'stopped') return null
  const reason = result.reason ?? 'unknown'
  const detail =
    typeof result.detail === 'string' && result.detail.length > 0
      ? `: ${result.detail.slice(0, 200)}`
      : ''
  throw new WorkflowError(`agent "${label}" failed (${reason})${detail}`)
}

function resultOutputTokens(result: AgentRunResult) {
  if (result.kind === 'ok') return Math.max(0, result.usage.outputTokens)
  if (result.kind === 'dead') return Math.max(0, result.usage?.outputTokens ?? 0)
  return 0
}

function withCumulativeUsage(result: AgentRunResult, outputTokens: number): AgentRunResult {
  if (result.kind === 'ok') return { ...result, usage: { outputTokens } }
  if (result.kind === 'dead' && outputTokens > 0) return { ...result, usage: { outputTokens } }
  return result
}
