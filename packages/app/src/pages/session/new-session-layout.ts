import type { Path, Project } from "@stodex-ai/sdk/v2/client"
import { directoryIdentity } from "@/utils/web-directory-status"

/** Inline new-session content width — keep in sync with session composer `placement === "inline"`. */
export const NEW_SESSION_CONTENT_WIDTH = "w-full max-w-[720px] px-0"

export function newSessionCheckout(path: Pick<Path, "directory" | "worktree">, directory: string) {
  return path.worktree && directoryIdentity(path.directory) === directoryIdentity(directory)
    ? path.worktree
    : directory
}

export function newSessionProjectRoot(project: Pick<Project, "id" | "worktree"> | undefined, checkout: string) {
  // The global project record is shared by unrelated folders and repositories without a first commit.
  return project && project.id !== "global" ? project.worktree : checkout
}

export function newSessionWorkspace(checkout: string, projectRoot: string) {
  return directoryIdentity(checkout) === directoryIdentity(projectRoot) ? "main" : checkout
}
