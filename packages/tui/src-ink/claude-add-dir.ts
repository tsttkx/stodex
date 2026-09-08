import path from "node:path"
import { homedir } from "node:os"
import { readdir } from "node:fs/promises"
import { LRUCache } from "lru-cache"

export const claudeAddDirectoryOptions = [
  { id: "yes-session", label: "Yes, for this session" },
  { id: "yes-remember", label: "Yes, and remember this directory" },
  { id: "no", label: "No" },
] as const

export function claudeAddDirectoryPattern(absolute: string) {
  return path.join(absolute, "*")
}

export function claudeRememberDirectoryPatch(absolute: string) {
  return {
    permission: {
      external_directory: {
        [claudeAddDirectoryPattern(absolute)]: "allow",
      },
    },
  }
}

export type ClaudeDirectorySuggestion = {
  id: string
  displayText: string
  description: "directory"
}

const directoryCache = new LRUCache<string, { name: string; path: string }[]>({
  max: 500,
  ttl: 5 * 60 * 1000,
})

export async function getClaudeDirectoryCompletions(partialPath: string, basePath: string, maxResults = 10) {
  if (!partialPath) return []
  const expanded = partialPath === "~" || partialPath.startsWith(`~${path.sep}`) || partialPath.startsWith("~/")
    ? path.join(homedir(), partialPath.slice(1))
    : path.resolve(basePath, partialPath)
  const endsWithSeparator = partialPath.endsWith("/") || partialPath.endsWith(path.sep)
  const directory = endsWithSeparator ? expanded : path.dirname(expanded)
  const prefix = endsWithSeparator ? "" : path.basename(partialPath).toLowerCase()
  const cached = directoryCache.get(directory)
  const entries = cached ?? await readdir(directory, { withFileTypes: true })
    .then((items) => items
      .filter((item) => item.isDirectory() && !item.name.startsWith("."))
      .map((item) => ({ name: item.name, path: path.join(directory, item.name) }))
      .slice(0, 100))
    .catch(() => [])
  if (!cached) directoryCache.set(directory, entries)
  return entries
    .filter((entry) => entry.name.toLowerCase().startsWith(prefix))
    .slice(0, maxResults)
    .map((entry): ClaudeDirectorySuggestion => ({
      id: entry.path,
      displayText: `${entry.name}/`,
      description: "directory",
    }))
}
