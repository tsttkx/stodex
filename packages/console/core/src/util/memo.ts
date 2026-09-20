export function memo<T>(fn: () => T, cleanup?: (input: T) => Promise<void>) {
  let value: T | undefined
  let loaded = false

  const result = (): T => {
    if (loaded) return value as T
    value = fn()
    loaded = true
    return value as T
  }
  result.reset = async () => {
    if (cleanup && loaded) await cleanup(value as T)
    loaded = false
    value = undefined
  }

  return result
}
