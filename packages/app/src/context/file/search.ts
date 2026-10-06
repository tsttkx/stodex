// Each picker keeps only its latest search. Files and @ directory completion are independent lanes.
export function createLatestFileSearch() {
  const pending = new Map<string, AbortController>()
  return {
    cancel() {
      pending.forEach((controller) => controller.abort())
      pending.clear()
    },
    async run(key: string, request: (signal: AbortSignal) => Promise<string[]>, signal?: AbortSignal) {
      pending.get(key)?.abort()
      const controller = new AbortController()
      pending.set(key, controller)
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          combined.removeEventListener("abort", finish)
          resolve()
        }
        const timer = setTimeout(finish, 120)
        combined.addEventListener("abort", finish, { once: true })
        if (combined.aborted) finish()
      })
      return Promise.resolve()
        .then(async () => {
          if (combined.aborted) return []
          const result = await request(combined)
          return combined.aborted ? [] : result
        })
        .catch((error: unknown) => {
          if (signal?.aborted) throw error
          if (controller.signal.aborted) return []
          throw error
        })
        .finally(() => {
          if (pending.get(key) === controller) pending.delete(key)
        })
    },
  }
}
