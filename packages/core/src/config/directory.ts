export * as ConfigDirectory from "./directory"

import path from "path"

export const primary = ".stodex"
export const names = [primary] as const

export function is(directory: string) {
  return names.some((name) => path.basename(directory) === name)
}

export function isPrimary(directory: string) {
  return path.basename(directory) === primary
}
