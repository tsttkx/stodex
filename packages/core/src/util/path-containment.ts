import { isAbsolute, relative, sep } from "node:path"

export function overlaps(a: string, b: string) {
  return contains(a, b) || contains(b, a)
}

export function contains(parent: string, child: string) {
  const result = relative(parent, child)
  return result === "" || (!isAbsolute(result) && result !== ".." && !result.startsWith(`..${sep}`))
}

export * as PathContainment from "./path-containment"
