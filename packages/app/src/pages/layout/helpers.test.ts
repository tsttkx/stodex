import { describe, expect, test } from "bun:test"
import {
  collectNewSessionDeepLinks,
  collectOpenProjectDeepLinks,
  drainPendingDeepLinks,
  libraryTableDeepLink,
  parseDeepLink,
  parseLibraryTableDeepLink,
  parseNewSessionDeepLink,
} from "./deep-links"
import { type Session } from "@stodex-ai/sdk/v2/client"
import {
  childSessionOnPath,
  closeHomeProject,
  displayName,
  effectiveWorkspaceOrder,
  errorMessage,
  hasProjectPermissions,
  homeProjectNavigation,
  homeProjectDirectories,
  homeSessionServerStatus,
  latestRootSession,
  projectForSession,
  toggleHomeProjectSelection,
} from "./helpers"
import { pathKey } from "@/utils/path-key"
import { ServerConnection } from "@/context/server"

const serverKey = ServerConnection.Key.make

const session = (input: Partial<Session> & Pick<Session, "id" | "directory">) =>
  ({
    title: "",
    version: "v2",
    parentID: undefined,
    messageCount: 0,
    permissions: { session: {}, share: {} },
    time: { created: 0, updated: 0, archived: undefined },
    ...input,
  }) as Session

describe("session project metadata", () => {
  test.each(["global", "shared-repository"])("directory owns the name and icon when project ID is %s", (id) => {
    const projects = ["ledger-summary", "stock-reducer", "csv-records"].map((name) => ({
      id,
      name,
      worktree: `D:/projects/${name}`,
      icon: { override: `${name}.png` },
    }))
    for (const project of projects) {
      expect(
        projectForSession(
          session({ id: "session", projectID: id, directory: `${project.worktree.replaceAll("/", "\\")}\\` }),
          projects,
        ),
      ).toBe(project)
    }
  })

  test("an exact opened directory wins over another project's sandbox alias", () => {
    const root = { id: "repository", worktree: "/repo", sandboxes: ["/worktree"], name: "Root" }
    const workspace = { id: "repository", worktree: "/worktree", name: "Workspace" }
    expect(
      projectForSession(session({ id: "session", projectID: "repository", directory: "/worktree" }), [root, workspace]),
    ).toBe(workspace)
    expect(projectForSession(session({ id: "session", projectID: "repository", directory: "/worktree" }), [root])).toBe(
      root,
    )
  })

  test("a retained tab cannot inherit an unrelated global or ambiguous directory after its project closes", () => {
    expect(
      projectForSession(session({ id: "session", projectID: "global", directory: "/ledger" }), [
        { id: "global", worktree: "/csv", name: "CSV" },
      ]),
    ).toBeUndefined()
    expect(
      projectForSession(session({ id: "session", projectID: "repository", directory: "/unlisted" }), [
        { id: "repository", worktree: "/ledger" },
        { id: "repository", worktree: "/csv" },
      ]),
    ).toBeUndefined()
  })

  test("a unique repository ID still resolves a session in its subdirectory", () => {
    const project = { id: "repository", worktree: "/repo", name: "Named repository" }
    expect(
      projectForSession(session({ id: "session", projectID: "repository", directory: "/repo/src" }), [project]),
    ).toBe(project)
  })
})

describe("layout deep links", () => {
  test("parses open-project deep links", () => {
    expect(parseDeepLink("stodex://open-project?directory=/tmp/demo")).toBe("/tmp/demo")
  })

  test("ignores non-project deep links", () => {
    expect(parseDeepLink("stodex://other?directory=/tmp/demo")).toBeUndefined()
    expect(parseDeepLink("https://example.com")).toBeUndefined()
  })

  test("ignores malformed deep links safely", () => {
    expect(() => parseDeepLink("stodex://open-project/%E0%A4%A%")).not.toThrow()
    expect(parseDeepLink("stodex://open-project/%E0%A4%A%")).toBeUndefined()
  })

  test("parses links when URL.canParse is unavailable", () => {
    const original = Object.getOwnPropertyDescriptor(URL, "canParse")
    Object.defineProperty(URL, "canParse", { configurable: true, value: undefined })
    try {
      expect(parseDeepLink("stodex://open-project?directory=/tmp/demo")).toBe("/tmp/demo")
    } finally {
      if (original) Object.defineProperty(URL, "canParse", original)
      if (!original) Reflect.deleteProperty(URL, "canParse")
    }
  })

  test("ignores open-project deep links without directory", () => {
    expect(parseDeepLink("stodex://open-project")).toBeUndefined()
    expect(parseDeepLink("stodex://open-project?directory=")).toBeUndefined()
  })

  test("collects only valid open-project directories", () => {
    const result = collectOpenProjectDeepLinks([
      "stodex://open-project?directory=/a",
      "stodex://other?directory=/b",
      "stodex://open-project?directory=/c",
    ])
    expect(result).toEqual(["/a", "/c"])
  })

  test("parses new-session deep links with optional prompt", () => {
    expect(parseNewSessionDeepLink("stodex://new-session?directory=/tmp/demo")).toEqual({ directory: "/tmp/demo" })
    expect(parseNewSessionDeepLink("stodex://new-session?directory=/tmp/demo&prompt=hello%20world")).toEqual({
      directory: "/tmp/demo",
      prompt: "hello world",
    })
  })

  test("ignores new-session deep links without directory", () => {
    expect(parseNewSessionDeepLink("stodex://new-session")).toBeUndefined()
    expect(parseNewSessionDeepLink("stodex://new-session?directory=")).toBeUndefined()
  })

  test("collects only valid new-session deep links", () => {
    const result = collectNewSessionDeepLinks([
      "stodex://new-session?directory=/a",
      "stodex://open-project?directory=/b",
      "stodex://new-session?directory=/c&prompt=ship%20it",
    ])
    expect(result).toEqual([{ directory: "/a" }, { directory: "/c", prompt: "ship it" }])
  })

  test("drains global deep links once", () => {
    const target = {
      __STODEX__: {
        deepLinks: ["stodex://open-project?directory=/a"],
      },
    } as unknown as Window & { __STODEX__?: { deepLinks?: string[] } }

    expect(drainPendingDeepLinks(target)).toEqual(["stodex://open-project?directory=/a"])
    expect(drainPendingDeepLinks(target)).toEqual([])
  })

  test("opens local library table links without a project and accepts legacy project links", () => {
    const entry = {
      item: "wsi_01a3bfc2dee0_5dfcb36a-ec50-4830-b846-5544acdad50f",
      table: "dd8a84bd-44a9-457f-a681-ccbcf0827c23",
    }
    const url = libraryTableDeepLink(entry)
    expect(url).toBe(`stodex://open-table?item=${entry.item}&table=${entry.table}`)
    expect(parseLibraryTableDeepLink(url)).toEqual(entry)
    const project = "ZDovcHJvamVjdA"
    expect(parseLibraryTableDeepLink(`${url}&project=${project}`)).toEqual({ ...entry, project })
    expect(libraryTableDeepLink({ ...entry, project })).toBe(url)
    expect(parseLibraryTableDeepLink(`${url}&project=`)).toBeUndefined()
    expect(parseLibraryTableDeepLink(`${url}&project=https%3A%2F%2Fexample.com`)).toBeUndefined()
    expect(parseLibraryTableDeepLink(`${url}&project=${project}&project=${project}`)).toBeUndefined()
    expect(parseLibraryTableDeepLink(`${url}&server=https://example.com`)).toBeUndefined()
    expect(parseLibraryTableDeepLink(`${url}&table=${entry.table}`)).toBeUndefined()
    expect(parseLibraryTableDeepLink(url.replace(entry.table, "invalid"))).toBeUndefined()
    expect(parseLibraryTableDeepLink(url.replace(entry.item, "wsi_abc"))).toBeUndefined()
    expect(parseLibraryTableDeepLink(url.replace("open-table?", "person@open-table?"))).toBeUndefined()
    expect(parseLibraryTableDeepLink(url.replace("open-table?", "open-table/override?"))).toBeUndefined()
  })

  test("delivers table links without consuming pending legacy links", () => {
    const target = {
      __STODEX__: {
        deepLinks: ["stodex://open-project?directory=/a", "stodex://open-table?item=example"],
      },
    } as unknown as Window
    expect(drainPendingDeepLinks(target, (url) => url.startsWith("stodex://open-table?"))).toEqual([
      "stodex://open-table?item=example",
    ])
    expect(drainPendingDeepLinks(target)).toEqual(["stodex://open-project?directory=/a"])
  })
})

describe("layout workspace helpers", () => {
  test("normalizes trailing slash in workspace key", () => {
    expect(String(pathKey("/tmp/demo///"))).toBe("/tmp/demo")
    expect(String(pathKey("C:\\tmp\\demo\\\\"))).toBe("C:/tmp/demo")
  })

  test("preserves posix and drive roots in workspace key", () => {
    expect(String(pathKey("/"))).toBe("/")
    expect(String(pathKey("///"))).toBe("/")
    expect(String(pathKey("C:\\"))).toBe("C:/")
    expect(String(pathKey("C://"))).toBe("C:/")
    expect(String(pathKey("C:///"))).toBe("C:/")
  })

  test("keeps local first while preserving known order", () => {
    const result = effectiveWorkspaceOrder("/root", ["/root", "/b", "/c"], ["/root", "/c", "/a", "/b"])
    expect(result).toEqual(["/root", "/c", "/b"])
  })

  test("finds the latest root session across workspaces", () => {
    const result = latestRootSession(
      [
        {
          path: { directory: "/root" },
          session: [session({ id: "root", directory: "/root", time: { created: 1, updated: 1, archived: undefined } })],
        },
        {
          path: { directory: "/workspace" },
          session: [
            session({
              id: "workspace",
              directory: "/workspace",
              time: { created: 2, updated: 2, archived: undefined },
            }),
          ],
        },
      ],
      120_000,
    )

    expect(result?.id).toBe("workspace")
  })

  test("detects project permissions with a filter", () => {
    const result = hasProjectPermissions(
      {
        root: [{ id: "perm-root" }, { id: "perm-hidden" }],
        child: [{ id: "perm-child" }],
      },
      (item) => item.id === "perm-child",
    )

    expect(result).toBe(true)
  })

  test("ignores project permissions filtered out", () => {
    const result = hasProjectPermissions(
      {
        root: [{ id: "perm-root" }],
      },
      () => false,
    )

    expect(result).toBe(false)
  })

  test("ignores archived and child sessions when finding latest root session", () => {
    const result = latestRootSession(
      [
        {
          path: { directory: "/workspace" },
          session: [
            session({
              id: "archived",
              directory: "/workspace",
              time: { created: 10, updated: 10, archived: 10 },
            }),
            session({
              id: "child",
              directory: "/workspace",
              parentID: "parent",
              time: { created: 20, updated: 20, archived: undefined },
            }),
            session({
              id: "root",
              directory: "/workspace",
              time: { created: 30, updated: 30, archived: undefined },
            }),
          ],
        },
      ],
      120_000,
    )

    expect(result?.id).toBe("root")
  })

  test("finds the direct child on the active session path", () => {
    const list = [
      session({ id: "root", directory: "/workspace" }),
      session({ id: "child", directory: "/workspace", parentID: "root" }),
      session({ id: "leaf", directory: "/workspace", parentID: "child" }),
    ]

    expect(childSessionOnPath(list, "root", "leaf")?.id).toBe("child")
    expect(childSessionOnPath(list, "child", "leaf")?.id).toBe("leaf")
    expect(childSessionOnPath(list, "root", "root")).toBeUndefined()
    expect(childSessionOnPath(list, "root", "other")).toBeUndefined()
  })

  test("formats fallback project display name", () => {
    expect(displayName({ worktree: "/tmp/app" })).toBe("app")
    expect(displayName({ worktree: "/tmp/app", name: "My App" })).toBe("My App")
    expect(displayName({ worktree: "/" })).toBe("/")
  })

  test.each([true, false])("stops traversing cyclic parent sessions (self: %s)", (self) => {
    const list = [
      session({ id: "child", directory: "/workspace", parentID: self ? "child" : "parent" }),
      session({ id: "parent", directory: "/workspace", parentID: "child" }),
      session({ id: "leaf", directory: "/workspace", parentID: "child" }),
    ]
    expect(childSessionOnPath(list, "root", "child")).toBeUndefined()
    expect(childSessionOnPath(list, "root", "leaf")).toBeUndefined()
    expect(childSessionOnPath(list, "child", "leaf")?.id).toBe("leaf")
  })

  test("scopes home project selection by server", () => {
    expect(
      toggleHomeProjectSelection(undefined, serverKey("https://debian.example"), "/home/luke/repos/amazon"),
    ).toEqual({
      server: serverKey("https://debian.example"),
      directory: "/home/luke/repos/amazon",
    })
    expect(
      toggleHomeProjectSelection(
        { server: serverKey("https://windows.example"), directory: "/home/luke/repos/amazon" },
        serverKey("https://debian.example"),
        "/home/luke/repos/amazon",
      ),
    ).toEqual({ server: serverKey("https://debian.example"), directory: "/home/luke/repos/amazon" })
    expect(
      toggleHomeProjectSelection(
        { server: serverKey("https://debian.example"), directory: "/home/luke/repos/amazon" },
        serverKey("https://debian.example"),
        "/home/luke/repos/amazon",
      ),
    ).toEqual({ server: serverKey("https://debian.example") })
  })

  test("closes a home project through its server context", () => {
    const closed: string[] = []

    expect(
      closeHomeProject(
        { server: serverKey("https://windows.example"), directory: "/shared" },
        serverKey("https://debian.example"),
        { close: (directory) => closed.push(directory) },
        "/shared",
      ),
    ).toEqual({ server: serverKey("https://windows.example"), directory: "/shared" })
    expect(closed).toEqual(["/shared"])
    expect(
      closeHomeProject(
        { server: serverKey("https://debian.example"), directory: "/shared" },
        serverKey("https://debian.example"),
        { close: (directory) => closed.push(directory) },
        "/shared",
      ),
    ).toEqual({ server: serverKey("https://debian.example") })
  })

  test("defers home project navigation until its server is active", () => {
    expect(
      homeProjectNavigation(serverKey("sidecar"), serverKey("https://debian.example"), "/YW1hem9u/session"),
    ).toEqual({
      server: serverKey("https://debian.example"),
      href: "/YW1hem9u/session",
    })
    expect(
      homeProjectNavigation(
        serverKey("https://debian.example"),
        serverKey("https://debian.example"),
        "/YW1hem9u/session",
      ),
    ).toEqual({
      href: "/YW1hem9u/session",
    })
  })

  test("preserves picker order when adding multiple projects", () => {
    expect(homeProjectDirectories(["/first", "/second"])).toEqual(["/first", "/second"])
    expect(homeProjectDirectories("/only")).toEqual(["/only"])
    expect(homeProjectDirectories(null)).toEqual([])
  })

  test("hides status derived from an inactive server", () => {
    let reads = 0
    const status = () => {
      reads++
      return { working: true, tint: "red" }
    }
    expect(homeSessionServerStatus(false, status)).toEqual({
      working: false,
      tint: undefined,
    })
    expect(reads).toBe(0)
    expect(homeSessionServerStatus(true, status)).toEqual({
      working: true,
      tint: "red",
    })
    expect(reads).toBe(1)
  })

  test("extracts api error message and fallback", () => {
    expect(errorMessage({ data: { message: "boom" } }, "fallback")).toBe("boom")
    expect(errorMessage(new Error("broken"), "fallback")).toBe("broken")
    expect(errorMessage("unknown", "fallback")).toBe("fallback")
  })
})
