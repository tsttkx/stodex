import { expect, test } from "bun:test"
import { projectMetadata } from "./project-metadata"

const projects = ["ledger-summary", "stock-reducer", "csv-records"].map((name) => ({
  id: "global",
  worktree: `D:/projects/${name}`,
  name: `Named ${name}`,
  icon: { override: `${name}.png`, color: name },
}))

test.each(projects)("directory enrichment retains its own raw name and icon for $worktree", (project) => {
  expect(projectMetadata(project.worktree.replaceAll("/", "\\"), projects, "global")).toBe(project)
  expect(projectMetadata(project.worktree, projects)).toBe(project)
})

test("one global metadata row cannot enrich a different opened directory", () => {
  expect(projectMetadata(projects[1].worktree, [projects[0]], "global")).toBeUndefined()
  expect(projectMetadata(projects[1].worktree, [projects[0]])).toBeUndefined()
})

test("directory metadata wins over a duplicate-ID map's last project", () => {
  expect(projectMetadata(projects[1].worktree, projects, "global", new Map([["global", projects[2]]]))).toBe(
    projects[1],
  )
})

test("a unique repository and its declared sandbox retain shared metadata", () => {
  const project = { ...projects[0], id: "repository", sandboxes: ["D:/sandboxes/review"] }
  expect(projectMetadata("D:/sandboxes/review/", [project], "repository")).toBe(project)
  expect(projectMetadata(`${project.worktree}/src`, [project], "repository")).toBe(project)
})
