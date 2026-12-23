// One gate for normal quit, relaunch and the final quit requested by electron-updater.
// The backend must stay available until every open editor has acknowledged its save.
export function createShutdown(input: {
  save: () => Promise<boolean>
  stop: () => Promise<void>
  quitting: (value: boolean) => void
  complete: (relaunch: boolean) => void
  failed: (error: unknown) => void
}) {
  let pending: Promise<void> | undefined
  let complete = false

  return {
    complete: () => complete,
    request(relaunch = false) {
      if (pending || complete) return pending ?? Promise.resolve()
      input.quitting(true)
      pending = Promise.resolve()
        .then(input.save)
        .then(async (saved) => {
          if (!saved) return
          await input.stop()
          complete = true
          input.complete(relaunch)
        })
        .catch(input.failed)
        .finally(() => {
          pending = undefined
          if (!complete) input.quitting(false)
        })
      return pending
    },
  }
}
