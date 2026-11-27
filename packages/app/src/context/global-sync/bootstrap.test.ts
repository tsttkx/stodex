import { describe, expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import { QueryClient } from "@tanstack/solid-query"
import {
  createStodexClient,
  type Config,
  type StodexClient,
  type Project,
  type Session,
} from "@stodex-ai/sdk/v2/client"
import type { NormalizedProviderListResponse } from "@stodex-ai/session-ui/context"
import { bootstrapDirectory, loadPathQuery, loadProvidersQuery } from "./bootstrap"
import type { State } from "./types"
import { createServerSession } from "../server-session"
import { ServerScope } from "@/utils/server-scope"

const provider = { all: new Map(), connected: [], default: {} } satisfies NormalizedProviderListResponse

function directoryState() {
  return createStore<State>({
    status: "loading",
    agent: [],
    command: [],
    reference: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider_ready: true,
    provider,
    config: {},
    path: { state: "", config: "", data: "", plans: "", worktree: "/project", directory: "/project", home: "/home" },
    session: [],
    sessionTotal: 0,
    session_status: {},
    session_working(id: string) {
      return this.session_status[id]?.type !== "idle"
    },
    session_diff: {},
    todo: {},
    permission: {},
    question: {},
    mcp_ready: true,
    mcp: {},
    mcp_resource: {},
    lsp_ready: true,
    lsp: [],
    vcs: undefined,
    limit: 5,
    message: {},
    part: {},
    part_text_accum_delta: {},
  })
}

describe("bootstrapDirectory", () => {
  test("surfaces path failures without starting directory services and recovers on retry", async () => {
    const [store, setStore] = directoryState()
    const state = { fail: true, loads: 0 }
    const requests: string[] = []
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const client = createStodexClient({
      baseUrl: "http://history.test",
      directory: "/project",
      fetch: Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = new URL(new Request(input, init).url)
          requests.push(url.pathname)
          if (url.pathname === "/path")
            return state.fail
              ? Response.json({ message: "Path unavailable" }, { status: 503 })
              : Response.json(store.path)
          if (url.pathname === "/provider") return Response.json({ all: [], connected: [], default: {} })
          if (url.pathname === "/config" || url.pathname === "/session/status") return Response.json({})
          if (url.pathname === "/api/reference") return Response.json({ data: [] })
          return Response.json([])
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const input = {
      directory: "/project",
      scope: ServerScope.local,
      mcp: false,
      sdk: client,
      store,
      setStore,
      global: { config: {}, path: store.path, project: [{ id: "project", worktree: "/project" } as Project], provider },
      queryClient,
      loadVcs: async () => {
        state.loads++
      },
      loadSessions: () => {
        state.loads++
      },
      translate: (key: string) => key,
    }
    await bootstrapDirectory(input)
    expect(store.bootstrapError).toBeDefined()
    expect(requests).toEqual(["/path"])
    expect(state.loads).toBe(0)
    state.fail = false
    await bootstrapDirectory(input)
    expect(store.bootstrapError).toBeUndefined()
    expect(store.status).toBe("complete")
    expect(state.loads).toBe(2)
    queryClient.clear()
  })

  for (const directoryStatus of ["missing", "not-directory", "unavailable"] as const) {
    test(`keeps ${directoryStatus} history and only loads the missing workspace chat catalog`, async () => {
      const [store, setStore] = directoryState()
      const requests: string[] = []
      const gate = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      const queryClient = new QueryClient()
      const client = createStodexClient({
        baseUrl: "http://history.test",
        directory: "/project",
        throwOnError: true,
        fetch: Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            const request = new Request(input, init)
            const url = new URL(request.url)
            requests.push(url.pathname)
            if (url.pathname === "/session/status") return Response.json({})
            if (directoryStatus === "missing") {
              if (url.pathname === "/agent") return Response.json([{ name: "general", mode: "primary", permission: [], options: {} }])
              if (url.pathname === "/config") return Response.json({ model: "test/test-model" })
              if (url.pathname === "/provider") return Response.json({ all: [], connected: [], default: {} })
            }
            expect(url.pathname).toBe("/path")
            expect(url.searchParams.get("directory")).toBe("/project")
            started.resolve()
            await gate.promise
            return Response.json({ ...store.path, directoryStatus })
          },
          { preconnect: fetch.preconnect },
        ),
      })
      const loading = bootstrapDirectory({
        directory: "/project",
        scope: ServerScope.local,
        mcp: true,
        sdk: client,
        store,
        setStore,
        global: { config: {}, path: store.path, project: [], provider },
        queryClient,
        loadVcs: async () => {
          throw new Error("Unavailable history must not load VCS")
        },
        loadSessions: () => {
          throw new Error("Unavailable history must not load directory runtime sessions")
        },
        translate: (key) => key,
      })
      await started.promise
      expect(store.status).toBe("partial")
      expect(requests).toEqual(["/path"])
      gate.resolve()
      await loading
      expect(store.status).toBe("complete")
      expect(requests.toSorted()).toEqual((directoryStatus === "missing"
        ? ["/path", "/session/status", "/agent", "/config", "/provider"]
        : ["/path", "/session/status"]).toSorted())
      expect(queryClient.getQueryData(loadPathQuery(ServerScope.local, "/project", client).queryKey)).toMatchObject({
        directory: "/project",
        directoryStatus,
      })
      expect(store.agent).toEqual(directoryStatus === "missing" ? [{ name: "general", mode: "primary", permission: [], options: {} }] : [])
      expect(store.command).toEqual([])
      queryClient.clear()
    })
  }

  test("restores cold busy status and pending requests only for the unavailable workspace's active owner", async () => {
    const [store, setStore] = directoryState()
    const requests: string[] = []
    const client = createStodexClient({
      baseUrl: "http://history.test",
      directory: "/project",
      throwOnError: true,
      fetch: Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const request = new Request(input, init)
          const url = new URL(request.url)
          requests.push(url.pathname)
          if (url.pathname === "/path") return Response.json({ ...store.path, directoryStatus: "missing" })
          if (url.pathname === "/agent") return Response.json([])
          if (url.pathname === "/config") return Response.json({})
          if (url.pathname === "/provider") return Response.json({ all: [], connected: [], default: {} })
          if (url.pathname === "/session/status") return Response.json({ ses_busy: { type: "busy" } })
          if (url.pathname === "/session/ses_busy")
            return Response.json({
              id: "ses_busy",
              slug: "busy",
              projectID: "project",
              directory: "/project",
              title: "Busy history",
              version: "1",
              time: { created: 1, updated: 1 },
            })
          if (url.pathname === "/api/permission/request" || url.pathname === "/api/question/request")
            return Response.json({ location: { directory: "/project" }, data: [] })
          if (url.pathname === "/permission" || url.pathname === "/question") return Response.json([])
          throw new Error(`Unexpected unavailable workspace IO: ${url.pathname}`)
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const session = createServerSession(client, { v2: true })
    const queryClient = new QueryClient()
    await bootstrapDirectory({
      directory: "/project",
      scope: ServerScope.local,
      mcp: true,
      sdk: client,
      store,
      setStore,
      global: { config: {}, path: store.path, project: [], provider },
      queryClient,
      session,
      loadVcs: async () => {
        throw new Error("No VCS for unavailable directory")
      },
      loadSessions: () => {
        throw new Error("No directory runtime sessions")
      },
      translate: (key) => key,
    })
    expect(session.data.session_working("ses_busy")).toBe(true)
    expect(store.status).toBe("complete")
    expect(requests).toContain("/session/status")
    expect(requests).toContain("/api/permission/request")
    expect(requests).toContain("/api/question/request")
    expect(requests).toContain("/provider")
    queryClient.clear()
  })

  test("marks a loading directory partial during bootstrap and complete after success", async () => {
    const mcpReads: string[] = []
    const [store, setStore] = directoryState()
    const config = Promise.withResolvers<{ data: Config }>()
    const started = Promise.withResolvers<void>()
    const state = { settled: false, sessionLoads: 0 }

    const loading = bootstrapDirectory({
      directory: "/project",
      scope: ServerScope.local,
      mcp: false,
      global: {
        config: {} satisfies Config,
        path: {
          state: "",
          config: "",
          data: "",
          plans: "",
          worktree: "/project",
          directory: "/project",
          home: "/home",
        },
        project: [{ id: "project", worktree: "/project" } as Project],
        provider,
      },
      sdk: {
        path: { get: async () => ({ data: store.path }) },
        app: { agents: async () => ({ data: [{ name: "build", mode: "primary" }] }) },
        config: {
          get: () => {
            started.resolve()
            return config.promise
          },
        },
        session: { status: async () => ({ data: {} }) },
        vcs: { get: async () => ({ data: undefined }) },
        command: {
          list: async () => {
            mcpReads.push("command")
            return { data: [] }
          },
        },
        permission: { list: async () => ({ data: [] }) },
        question: { list: async () => ({ data: [] }) },
        v2: { reference: { list: async () => ({ data: { data: [] } }) } },
        mcp: {
          status: async () => {
            mcpReads.push("status")
            return { data: {} }
          },
        },
        provider: { list: async () => ({ data: { all: [], connected: [], default: {} } }) },
      } as unknown as StodexClient,
      store,
      setStore,
      loadVcs: async () => {},
      loadSessions() {
        state.sessionLoads++
      },
      translate: (key) => key,
      queryClient: new QueryClient(),
    }).then(() => {
      state.settled = true
    })

    expect(store.status).toBe("partial")
    await started.promise
    config.resolve({ data: {} })
    expect(state.settled).toBe(false)
    await loading

    expect(store.status).toBe("complete")
    expect(state.sessionLoads).toBe(1)
    expect(mcpReads).toEqual([])
  })

  test("seeds session status even while warming session info stalls", async () => {
    const [store, setStore] = directoryState()
    const stalled = Promise.withResolvers<{ data: Session }>()
    const client = {
      path: { get: async () => ({ data: store.path }) },
      app: { agents: async () => ({ data: [{ name: "build", mode: "primary" }] }) },
      config: { get: async () => ({ data: {} }) },
      session: {
        status: async () => ({ data: { ses_busy: { type: "busy" } } }),
        get: () => stalled.promise,
      },
      vcs: { get: async () => ({ data: undefined }) },
      command: { list: async () => ({ data: [] }) },
      permission: { list: async () => ({ data: [] }) },
      question: { list: async () => ({ data: [] }) },
      v2: { reference: { list: async () => ({ data: { data: [] } }) } },
      mcp: { status: async () => ({ data: {} }) },
      provider: { list: async () => ({ data: { all: [], connected: [], default: {} } }) },
    } as unknown as StodexClient
    const session = createServerSession(client)
    const stale: Session = {
      id: "ses_stale",
      slug: "ses_stale",
      projectID: "project",
      directory: "/project",
      title: "stale",
      version: "1",
      time: { created: 1, updated: 1 },
    }
    session.remember(stale)
    session.set("session_status", stale.id, { type: "busy" })

    const loading = bootstrapDirectory({
      directory: "/project",
      scope: ServerScope.local,
      mcp: false,
      global: {
        config: {} satisfies Config,
        path: {
          state: "",
          config: "",
          data: "",
          plans: "",
          worktree: "/project",
          directory: "/project",
          home: "/home",
        },
        project: [{ id: "project", worktree: "/project" } as Project],
        provider,
      },
      sdk: client,
      store,
      setStore,
      loadVcs: async () => {},
      loadSessions() {},
      translate: (key) => key,
      queryClient: new QueryClient(),
      session,
    })

    const deadline = Date.now() + 500
    while (!session.data.session_working("ses_busy") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    expect(session.data.session_status["ses_busy"]?.type).toBe("busy")
    expect(session.data.session_status[stale.id]).toBeUndefined()
    stalled.resolve({ data: { ...stale, id: "ses_busy" } })
    await loading
    expect(store.status).toBe("complete")
  })
})

describe("query keys", () => {
  test("partitions identical directories by server scope", () => {
    const client = {} as StodexClient
    const remote = "https://debian.example" as typeof ServerScope.local

    expect([...loadPathQuery(ServerScope.local, "/repo", client).queryKey]).toEqual(["local", "/repo", "path"])
    expect([...loadPathQuery(remote, "/repo", client).queryKey]).toEqual(["https://debian.example", "/repo", "path"])
    expect([...loadProvidersQuery(remote, null, client).queryKey]).toEqual([
      "https://debian.example",
      null,
      "providers",
    ])
    expect(loadProvidersQuery(remote, "D:\\project", client).queryKey).toEqual(
      loadProvidersQuery(remote, "D:/project", client).queryKey,
    )
  })
})
