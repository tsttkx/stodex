export * as SessionPlan from "./plan"

import { mkdirSync } from "node:fs"
import path from "node:path"
import { Global } from "../global"

let directory: string | undefined

export function getPlansDirectory() {
  if (directory) return directory
  directory = Global.make().plans
  mkdirSync(directory, { recursive: true })
  return directory
}

export function getPlanFilePath(input: { readonly slug: string; readonly timeCreated: number }) {
  return path.join(getPlansDirectory(), `${input.timeCreated}-${input.slug}.md`)
}
