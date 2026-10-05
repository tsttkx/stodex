import { AwsClient } from "aws4fetch"
import { lazy } from "@opencode-ai/core/util/lazy"

export namespace Storage {
  export interface Adapter {
    read(path: string): Promise<string | undefined>
    readVersioned(path: string): Promise<{ value: string; etag: string } | undefined>
    write(path: string, value: string): Promise<void>
    compareAndSwap(path: string, value: string, etag?: string): Promise<boolean>
    remove(path: string): Promise<void>
    list(options?: { prefix?: string; limit?: number; after?: string; before?: string }): Promise<string[]>
  }

  function createAdapter(client: AwsClient, endpoint: string, bucket: string): Adapter {
    const base = `${endpoint}/${bucket}`
    function objectURL(path: string) {
      const segments = path.split("/")
      if (segments.some((segment) => segment === "." || segment === "..")) throw new Error("Invalid storage path")
      return `${base}/${segments.map(encodeURIComponent).join("/")}`
    }
    return {
      async read(path: string): Promise<string | undefined> {
        const response = await client.fetch(objectURL(path))
        if (response.status === 404) return undefined
        if (!response.ok) throw new Error(`Failed to read ${path}: ${response.status}`)
        return response.text()
      },

      async write(path: string, value: string): Promise<void> {
        const response = await client.fetch(objectURL(path), {
          method: "PUT",
          body: value,
          headers: {
            "Content-Type": "application/json",
          },
        })
        if (!response.ok) throw new Error(`Failed to write ${path}: ${response.status}`)
      },

      async readVersioned(path) {
        const response = await client.fetch(objectURL(path))
        if (response.status === 404) return undefined
        if (!response.ok) throw new Error(`Failed to read ${path}: ${response.status}`)
        const etag = response.headers.get("etag")
        if (!etag) throw new Error(`Missing ETag for ${path}`)
        return { value: await response.text(), etag }
      },

      async compareAndSwap(path, value, etag) {
        const response = await client.fetch(objectURL(path), {
          method: "PUT",
          body: value,
          headers: {
            "Content-Type": "application/json",
            ...(etag ? { "If-Match": etag } : { "If-None-Match": "*" }),
          },
        })
        if (response.status === 412 || response.status === 409) return false
        if (!response.ok) throw new Error(`Failed to write ${path}: ${response.status}`)
        return true
      },

      async remove(path: string): Promise<void> {
        const response = await client.fetch(objectURL(path), {
          method: "DELETE",
        })
        if (!response.ok) throw new Error(`Failed to remove ${path}: ${response.status}`)
      },

      async list(options?: { prefix?: string; limit?: number; after?: string; before?: string }): Promise<string[]> {
        const prefix = options?.prefix || ""
        const keys: string[] = []
        const tokens = new Set<string>()
        const afterPath = options?.after ? prefix + options.after + ".json" : undefined
        let continuation: string | undefined
        do {
          const params = new URLSearchParams({ "list-type": "2", prefix })
          const remaining = options?.limit === undefined ? 1000 : options.limit - keys.length
          if (remaining <= 0) break
          params.set("max-keys", Math.min(1000, remaining).toString())
          if (continuation) params.set("continuation-token", continuation)
          if (!continuation && afterPath) params.set("start-after", afterPath)
          const response = await client.fetch(`${base}?${params}`)
          if (!response.ok) throw new Error(`Failed to list ${prefix}: ${response.status}`)
          const xml = await response.text()
          const regex = /<Key>([^<]*)<\/Key>/g
          let match
          while ((match = regex.exec(xml)) !== null) keys.push(decodeXML(match[1]))
          if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml)) break
          const next = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1]
          if (!next) throw new Error(`Missing continuation token while listing ${prefix}`)
          continuation = decodeXML(next)
          if (tokens.has(continuation)) throw new Error(`Repeated continuation token while listing ${prefix}`)
          tokens.add(continuation)
        } while (options?.limit === undefined || keys.length < options.limit)
        if (options?.before) {
          const beforePath = prefix + options.before + ".json"
          return keys.filter((key) => key < beforePath)
        }
        return keys
      },
    }
  }

  function decodeXML(value: string) {
    return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity, code: string) => {
      const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
      const key = code.toLowerCase()
      if (Object.hasOwn(named, key)) return named[key]
      const point = Number.parseInt(key.slice(key[1] === "x" ? 2 : 1), key[1] === "x" ? 16 : 10)
      return Number.isSafeInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity
    })
  }

  function s3(): Adapter {
    const bucket = process.env.OPENCODE_STORAGE_BUCKET!
    const region = process.env.OPENCODE_STORAGE_REGION || "us-east-1"
    const client = new AwsClient({
      region,
      accessKeyId: process.env.OPENCODE_STORAGE_ACCESS_KEY_ID!,
      secretAccessKey: process.env.OPENCODE_STORAGE_SECRET_ACCESS_KEY!,
    })
    return createAdapter(client, `https://s3.${region}.amazonaws.com`, bucket)
  }

  function r2() {
    const accountId = process.env.OPENCODE_STORAGE_ACCOUNT_ID!
    const client = new AwsClient({
      accessKeyId: process.env.OPENCODE_STORAGE_ACCESS_KEY_ID!,
      secretAccessKey: process.env.OPENCODE_STORAGE_SECRET_ACCESS_KEY!,
    })
    return createAdapter(client, `https://${accountId}.r2.cloudflarestorage.com`, process.env.OPENCODE_STORAGE_BUCKET!)
  }

  const adapter = lazy(() => {
    const type = process.env.OPENCODE_STORAGE_ADAPTER
    if (type === "r2") return r2()
    if (type === "s3") return s3()
    throw new Error("No storage adapter configured")
  })

  function resolve(key: string[]) {
    return key.join("/") + ".json"
  }

  export async function read<T>(key: string[]) {
    const result = await adapter().read(resolve(key))
    if (!result) return undefined
    return JSON.parse(result) as T
  }

  export function write<T>(key: string[], value: T) {
    return adapter().write(resolve(key), JSON.stringify(value))
  }

  // Object-store preconditions serialize updates across workers and service instances.
  // The callback can run again after a conflict and must not perform external writes.
  export async function mutate<T>(key: string[], fn: (current: T | undefined) => T | Promise<T>) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const current = await adapter().readVersioned(resolve(key))
      const next = await fn(current ? (JSON.parse(current.value) as T) : undefined)
      if (await adapter().compareAndSwap(resolve(key), JSON.stringify(next), current?.etag)) return next
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, 2 ** attempt) * Math.random()))
    }
    throw new Error(`Concurrent updates prevented writing ${resolve(key)}`)
  }

  export function remove(key: string[]) {
    return adapter().remove(resolve(key))
  }

  export async function list(options?: { prefix?: string[]; limit?: number; after?: string; before?: string }) {
    const p = options?.prefix ? options.prefix.join("/") + (options.prefix.length ? "/" : "") : ""
    const result = await adapter().list({
      prefix: p,
      limit: options?.limit,
      after: options?.after,
      before: options?.before,
    })
    return result.map((x) => x.replace(/\.json$/, "").split("/"))
  }

  export async function update<T>(key: string[], fn: (draft: T) => void) {
    const val = await read<T>(key)
    if (!val) throw new Error("Not found")
    fn(val)
    await write(key, val)
    return val
  }
}
