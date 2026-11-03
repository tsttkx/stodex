import { WorkflowAbortedError } from "@stodex-ai/workflow-engine/errors"

/** Keeps pause/restart requests with the live run, independent of the TUI connection. */
export function createWorkflowControls() {
  const actions = new Map<number, "restart" | "stop">()
  const waiters = new Set<() => void>()
  const state = { paused: false }
  return {
    actions,
    get paused() {
      return state.paused
    },
    setPaused(paused: boolean) {
      state.paused = paused
      if (!paused) [...waiters].forEach((resume) => resume())
    },
    async wait(signal: AbortSignal) {
      if (signal.aborted) throw new WorkflowAbortedError()
      if (!state.paused) return
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          waiters.delete(resume)
          signal.removeEventListener("abort", abort)
        }
        const resume = () => {
          cleanup()
          resolve()
        }
        const abort = () => {
          cleanup()
          reject(new WorkflowAbortedError())
        }
        waiters.add(resume)
        signal.addEventListener("abort", abort, { once: true })
      })
      if (signal.aborted) throw new WorkflowAbortedError()
    },
  }
}
