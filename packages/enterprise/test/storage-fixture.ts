import { afterAll, mock } from "bun:test"
import { createHash } from "node:crypto"

// Only the signed cloud HTTP boundary is replaced. Storage, Share, and their CAS retry logic are real.
export const cloud = {
  objects: new Map<string, string>(),
  reads: [] as string[],
  writes: [] as { path: string; headers: Headers; status: number }[],
  conflict: 0,
  fail: 0,
  failDelete: undefined as string | undefined,
  omitETag: false,
  barrier: undefined as { remaining: number; waiting: (() => void)[] } | undefined,
  listPageSize: undefined as number | undefined,
  readBarrier: undefined as { path: string; reached: () => void; released: Promise<void> } | undefined,
  deleteBarrier: undefined as { path: string; reached: () => void; released: Promise<void> } | undefined,
  holdNextRead(path: string) {
    const reached = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    this.readBarrier = { path, reached: reached.resolve, released: released.promise }
    return { reached: reached.promise, release: released.resolve }
  },
  holdNextDelete(path: string) {
    const reached = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    this.deleteBarrier = { path, reached: reached.resolve, released: released.promise }
    return { reached: reached.promise, release: released.resolve }
  },
  holdReads(count: number) {
    this.barrier = { remaining: count, waiting: [] }
  },
  async fetch(input: RequestInfo | URL, init?: RequestInit) {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const path = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ""))
    if (url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? ""
      const after = url.searchParams.get("start-after")
      const continuation = url.searchParams.get("continuation-token")
      const limit = Math.min(Number(url.searchParams.get("max-keys") ?? 1000), this.listPageSize ?? 1000)
      const all = [...this.objects.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const offset = continuation ? Number(continuation) : 0
      const keys = all.slice(offset, offset + limit)
      const next = offset + keys.length < all.length ? String(offset + keys.length) : undefined
      const encode = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
      return new Response(
        `<ListBucketResult>${keys.map((key) => `<Contents><Key>${encode(key)}</Key></Contents>`).join("")}` +
          `<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`,
      )
    }
    const value = this.objects.get(path)
    const etag = value === undefined ? undefined : `"${createHash("sha256").update(value).digest("hex")}"`
    if (request.method === "GET") {
      this.reads.push(path)
      if (this.readBarrier?.path === path) {
        const barrier = this.readBarrier
        this.readBarrier = undefined
        barrier.reached()
        await barrier.released
      }
      // Hold snapshots of both reads so concurrent workers definitely start from the same version.
      const barrier = this.barrier
      if (path.startsWith("share_snapshot/") && barrier && barrier.remaining > 0) {
        barrier.remaining--
        await new Promise<void>((resolve) => {
          barrier.waiting.push(resolve)
          if (barrier.remaining === 0) {
            this.barrier = undefined
            barrier.waiting.forEach((release) => release())
          }
        })
      }
      return value === undefined
        ? new Response(null, { status: 404 })
        : new Response(value, { headers: this.omitETag ? {} : { etag: etag! } })
    }
    if (request.method === "PUT") {
      const body = await request.text()
      const match = request.headers.get("if-match")
      const none = request.headers.get("if-none-match")
      const current = this.objects.get(path)
      const currentETag = current === undefined ? undefined : `"${createHash("sha256").update(current).digest("hex")}"`
      const status =
        this.fail ||
        (this.conflict > 0
          ? (this.conflict--, 409)
          : (match && match !== currentETag) || (none === "*" && current !== undefined)
            ? 412
            : 200)
      this.writes.push({ path, headers: request.headers, status })
      if (status === 200) this.objects.set(path, body)
      return new Response(null, { status })
    }
    if (request.method === "DELETE") {
      if (this.deleteBarrier?.path === path) {
        const barrier = this.deleteBarrier
        this.deleteBarrier = undefined
        barrier.reached()
        await barrier.released
      }
      if (this.failDelete === path) return new Response(null, { status: 503 })
      this.objects.delete(path)
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected cloud operation: ${request.method} ${url}`)
  },
}

const previous = {
  OPENCODE_STORAGE_ADAPTER: process.env.OPENCODE_STORAGE_ADAPTER,
  OPENCODE_STORAGE_BUCKET: process.env.OPENCODE_STORAGE_BUCKET,
}
process.env.OPENCODE_STORAGE_ADAPTER = "s3"
process.env.OPENCODE_STORAGE_BUCKET = "fixture"
mock.module("aws4fetch", () => ({
  AwsClient: class {
    fetch = cloud.fetch.bind(cloud)
  },
}))
afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
