// One gate for normal quit, relaunch and the final quit requested by electron-updater.
// The backend must stay available until every open editor has acknowledged its save.
export function createShutdown(input: {
  save: () => Promise<boolean>
  stop: () => Promise<void>
  quitting: (value: boolean) => void
  installOnExit: (relaunch: boolean) => Promise<boolean>
  complete: (relaunch: boolean, installing: boolean) => void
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
          // A rejected update must never leave a window open without its backend.
          const installing = await Promise.resolve()
            .then(() => input.installOnExit(relaunch))
            .catch((error) => {
              input.failed(error)
              return false
            })
          complete = true
          input.complete(relaunch, installing)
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
