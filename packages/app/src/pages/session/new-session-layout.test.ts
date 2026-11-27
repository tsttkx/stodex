import { expect, test } from "bun:test"
import { newSessionCheckout, newSessionProjectRoot, newSessionWorkspace } from "./new-session-layout"

test("the main checkout is local across Windows spellings and from its subdirectories", () => {
  const checkout = newSessionCheckout({ directory: "D:\\Project", worktree: "D:\\Project\\" }, "d:/project/")
  expect(newSessionWorkspace(checkout, "D:/PROJECT")).toBe("main")
  const unc = newSessionCheckout({ directory: "//SERVER/Code/project/src", worktree: "\\\\Server\\Code\\Project" }, "//server/code/project/src")
  expect(newSessionWorkspace(unc, "//server/code/project")).toBe("main")
})

test("a linked checkout keeps its own path, even with the same project folder name", () => {
  const checkout = newSessionCheckout({ directory: "D:/sandbox/project/src", worktree: "D:/sandbox/project" }, "D:/sandbox/project/src")
  const root = newSessionProjectRoot({ id: "repo-1", worktree: "D:/project" }, checkout)
  expect(newSessionWorkspace(checkout, root)).toBe("D:/sandbox/project")
  expect(newSessionWorkspace("/Work/Project", "/work/project")).toBe("/Work/Project")
})

test("a stale worktree response from the previous directory cannot relabel a new session", () => {
  expect(newSessionCheckout({ directory: "/previous", worktree: "/previous" }, "/project")).toBe("/project")
  expect(newSessionWorkspace(newSessionCheckout({ directory: "", worktree: "" }, "d:/PROJECT/"), "D:\\project")).toBe("main")
})

test("an unborn Git repository stays local even if another folder last updated the shared global record", () => {
  const checkout = newSessionCheckout({ directory: "C:/media/project", worktree: "C:/media/project" }, "c:/MEDIA/project")
  const root = newSessionProjectRoot({ id: "global", worktree: "C:/token-trace/compact-off" }, checkout)
  expect(root).toBe("C:/media/project")
  expect(newSessionWorkspace(checkout, root)).toBe("main")
})
