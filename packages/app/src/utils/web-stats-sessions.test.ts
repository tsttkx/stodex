import { fetch } from "bun"
import { describe, expect, test } from "bun:test"
import { createStodexClient, type Session, type SessionV2Info } from "@stodex-ai/sdk/v2/client"
import { loadCompactStatsSessions, loadWebStatsSessions } from "./web-stats-sessions"

// HappyDOM replaces Response; Bun.serve requires Bun's native response constructor.
const NativeResponse = (await fetch("data:,")).constructor as typeof Response

function row(index: number): SessionV2Info {
  return {
    id: `ses_stats_${String(index).padStart(3, "0")}`,
    projectID: "project",
    title: `Session ${index}`,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    location: { directory: index === 100 ? "/archived" : "/repo" },
    time: { created: 1000, updated: 1000, ...(index === 100 ? { archived: 2000 } : {}) },
    ...(index === 101 ? { parentID: "ses_parent" } : {}),
  }
}

test("compact usage index follows same-timestamp ties and includes archived roots without hydrating transcripts", async () => {
  const pages: (string | null)[] = []
  const host = Bun.serve({
    port: 0,
    fetch(request) {
      if (request.method === "OPTIONS") return response(null)
      const url = new URL(request.url)
      if (url.pathname !== "/experimental/session" || url.searchParams.get("archived") !== "true")
        return response(null, { status: 400 })
      const cursor = url.searchParams.get("cursorID")
      pages.push(cursor)
      const record = legacy(row(cursor ? 1 : 100))
      return response([record], {
        headers: cursor
          ? {}
          : {
              "x-next-cursor": "1000",
              "x-next-cursor-id": record.id,
              "access-control-expose-headers": "x-next-cursor, x-next-cursor-id",
            },
      })
    },
  })
  try {
    const client = createStodexClient({ baseUrl: host.url.href })
    const sessions = await loadCompactStatsSessions(
      { client, ensureDirSdkContext: () => ({ client }) },
      new AbortController().signal,
    )
    expect(sessions.map((item) => item.id)).toEqual([row(100).id, row(1).id])
    expect(pages).toEqual([null, row(100).id])
  } finally {
    host.stop(true)
  }
})

function legacy(value: SessionV2Info): Session {
  return {
    id: value.id,
    slug: `real-slug-${value.id}`,
    version: "1",
    projectID: value.projectID,
    title: value.title,
    directory: value.location.directory,
    time: value.time,
    metadata: { preserved: true },
  }
}

describe("Web statistics native session pagination", () => {
  test("hydrates all same-timestamp roots and archived sessions through opaque pages, with at most three reads in flight", async () => {
    const cursors: (string | null)[] = []
    const hydrated: { id: string; directory: string }[] = []
    const concurrency = { active: 0, maximum: 0 }
    const rows = Array.from({ length: 102 }, (_, index) => row(index))
    const host = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "OPTIONS") return response(null)
        const url = new URL(request.url)
        if (url.pathname === "/api/session") {
          const cursor = url.searchParams.get("cursor")
          cursors.push(cursor)
          expect(url.searchParams.get("directory")).toBeNull()
          return response(
            cursor === null
              ? { data: rows.slice(0, 100), cursor: { next: "opaque-tuple-page2" } }
              : cursor === "opaque-tuple-page2"
                ? { data: rows.slice(100), cursor: { next: "opaque-tuple-end" } }
                : { data: [], cursor: {} },
          )
        }
        const value = rows.find((row) => url.pathname === `/session/${row.id}`)
        if (!value) return new NativeResponse("Unexpected request", { status: 404 })
        concurrency.active++
        concurrency.maximum = Math.max(concurrency.maximum, concurrency.active)
        await Bun.sleep(1)
        hydrated.push({
          id: value.id,
          directory:
            url.searchParams.get("directory") ?? decodeURIComponent(request.headers.get("x-stodex-directory") ?? ""),
        })
        concurrency.active--
        return response(legacy(value))
      },
    })
    try {
      const server = {
        client: createStodexClient({ baseUrl: host.url.href }),
        ensureDirSdkContext: (directory: string) => ({
          client: createStodexClient({ baseUrl: host.url.href, directory }),
        }),
      }
      const sessions = await loadWebStatsSessions(server, new AbortController().signal)
      expect(cursors).toEqual([null, "opaque-tuple-page2", "opaque-tuple-end"])
      expect(sessions).toHaveLength(101)
      expect(new Set(sessions.map((session) => session.id)).size).toBe(101)
      expect(sessions.find((session) => session.id === rows[100]!.id)).toEqual(legacy(rows[100]!))
      expect(hydrated).toContainEqual({ id: rows[100]!.id, directory: "/archived" })
      expect(hydrated.some((item) => item.id === rows[101]!.id)).toBe(false)
      expect(concurrency.maximum).toBeLessThanOrEqual(3)
      expect(concurrency.maximum).toBeGreaterThan(1)
    } finally {
      host.stop(true)
    }
  })

  test("a repeated native cursor fails rather than returning partial statistics", async () => {
    const paths: string[] = []
    const host = Bun.serve({
      port: 0,
      fetch(request) {
        if (request.method === "OPTIONS") return response(null)
        paths.push(new URL(request.url).pathname)
        return response({ data: [row(0)], cursor: { next: "repeated" } })
      },
    })
    try {
      const client = createStodexClient({ baseUrl: host.url.href })
      await expect(
        loadWebStatsSessions({ client, ensureDirSdkContext: () => ({ client }) }, new AbortController().signal),
      ).rejects.toThrow("cursor did not advance")
      expect(paths).toEqual(["/api/session", "/api/session"])
    } finally {
      host.stop(true)
    }
  })

  test("closing a pending list cancels it without requesting any session details", async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const paths: string[] = []
    const host = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "OPTIONS") return response(null)
        paths.push(new URL(request.url).pathname)
        entered.resolve()
        await gate.promise
        return response({ data: [row(0)], cursor: {} })
      },
    })
    try {
      const client = createStodexClient({ baseUrl: host.url.href })
      const abort = new AbortController()
      const result = loadWebStatsSessions({ client, ensureDirSdkContext: () => ({ client }) }, abort.signal)
      const rejection = result.then(
        () => false,
        () => true,
      )
      await entered.promise
      abort.abort()
      expect(await rejection).toBe(true)
      gate.resolve()
      expect(paths).toEqual(["/api/session"])
    } finally {
      gate.resolve()
      host.stop(true)
    }
  })

  test("a failed root hydration rejects the complete load instead of returning the successful subset", async () => {
    const reads: string[] = []
    const host = Bun.serve({
      port: 0,
      fetch(request) {
        if (request.method === "OPTIONS") return response(null)
        const path = new URL(request.url).pathname
        if (path === "/api/session") return response({ data: [row(0), row(1), row(2), row(3)], cursor: {} })
        reads.push(path)
        return response({ message: "Session metadata unavailable" }, { status: 503 })
      },
    })
    try {
      const client = createStodexClient({ baseUrl: host.url.href })
      await expect(
        loadWebStatsSessions({ client, ensureDirSdkContext: () => ({ client }) }, new AbortController().signal),
      ).rejects.toThrow("Session metadata unavailable")
      expect(reads.length).toBeGreaterThan(0)
      expect(reads.length).toBeLessThanOrEqual(3)
      expect(reads).not.toContain(`/session/${row(3).id}`)
    } finally {
      host.stop(true)
    }
  })
})

function response(data: unknown, init?: ResponseInit) {
  return NativeResponse.json(data, {
    ...init,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-expose-headers": "x-next-cursor",
      ...init?.headers,
    },
  })
}
