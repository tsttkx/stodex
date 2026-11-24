export type LibraryAutosave = ReturnType<typeof libraryAutosave>

export function libraryAutosave(dirty: () => boolean, write: () => Promise<boolean>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<boolean> | undefined
  let generation = 0
  const cancel = () => clearTimeout(timer)
  const flush = (): Promise<boolean> => {
    cancel()
    if (active) return active
    if (!dirty()) return Promise.resolve(true)
    const drain = async () => {
      while (dirty()) {
        const started = generation
        if (!await write()) return false
        if (generation === started) break
        cancel()
      }
      return !dirty()
    }
    active = drain().finally(() => { active = undefined })
    return active
  }
  return {
    pending: () => !!active || dirty(),
    flush,
    cancel,
    schedule() {
      generation++
      cancel()
      if (dirty()) timer = setTimeout(() => void flush(), 1200)
    },
  }
}
