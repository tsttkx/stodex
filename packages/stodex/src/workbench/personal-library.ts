import path from "node:path"
import { mkdir, realpath } from "node:fs/promises"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { checkPath, importProjectLibrary } from "./store"

export async function resolvePersonalLibrary(dataDirectory: string) {
  const data = await realpath(personalMaterialsRoot(dataDirectory))
  const directory = path.join(data, "library")
  await checkPath(data, directory)
  return directory
}

export async function initializePersonalLibrary(dataDirectory: string, projectDirectory?: string) {
  const directory = await resolvePersonalLibrary(dataDirectory)
  await mkdir(directory, { recursive: true })
  await checkPath(path.dirname(directory), directory)
  if (projectDirectory) await importProjectLibrary(projectDirectory, directory)
  return directory
}
