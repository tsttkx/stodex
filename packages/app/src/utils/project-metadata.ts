import { pathKey } from "./path-key"

export function projectMetadata<T extends { id?: string; worktree: string; sandboxes?: string[] }>(
  directory: string,
  projects: T[],
  projectID?: string,
  byID?: Map<string, T>,
) {
  const key = pathKey(directory)
  const exact = projects.find((project) => pathKey(project.worktree) === key)
  if (exact) return exact
  const sandbox = projects.find((project) => project.sandboxes?.some((item) => pathKey(item) === key))
  if (sandbox) return sandbox
  // "global" identifies unrelated directories, while multiple opened
  // workspaces may also share a repository ID. Neither picks a display owner.
  if (!projectID || projectID === "global") return
  const matches = projects.filter((project) => project.id === projectID)
  if (matches.length > 1) return
  return byID?.get(projectID) ?? matches[0]
}
