/**
 * Vite plugin that exposes a POST endpoint for the timeline playground
 * to write CSS changes back to source files on disk.
 *
 * POST /__playground/apply-css
 * Body: { edits: Array<{ file: string; anchor: string; prop: string; value: string }> }
 *
 * For each edit the plugin finds `anchor` in the file, then locates the
 * next `prop: <anything>;` after it and replaces the value portion.
 * `file` is a basename resolved against the UI component packages.
 */
import type { Plugin } from "vite"
import type { IncomingMessage, ServerResponse } from "node:http"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const roots = [path.resolve(here, "../../session-ui/src/components"), path.resolve(here, "../../ui/src/components")]

const ENDPOINT = "/__playground/apply-css"

type Edit = { file: string; anchor: string; prop: string; value: string }
type Result = { file: string; prop: string; ok: boolean; error?: string }

function applyEdits(content: string, edits: Edit[]): { content: string; results: Result[] } {
  const results: Result[] = []
  let out = content

  for (const edit of edits) {
    const name = edit.file
    const idx = out.indexOf(edit.anchor)
    if (idx === -1) {
      results.push({ file: name, prop: edit.prop, ok: false, error: `Anchor not found: ${edit.anchor.slice(0, 50)}` })
      continue
    }

    // From the anchor position, find the next occurrence of `prop: <value>`
    // We match `prop:` followed by any value up to `;`
    const after = out.slice(idx)
    const re = new RegExp(`(^|[;{\\r\\n])(\\s*${escapeRegex(edit.prop)}\\s*:\\s*)([^;]+)(;)`)
    const match = re.exec(after)
    if (!match) {
      results.push({ file: name, prop: edit.prop, ok: false, error: `Property "${edit.prop}" not found after anchor` })
      continue
    }

    const start = idx + match.index + match[1].length + match[2].length
    const end = start + match[3].length
    out = out.slice(0, start) + edit.value + out.slice(end)
    results.push({ file: name, prop: edit.prop, ok: true })
  }

  return { content: out, results }
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function playgroundCss(): Plugin {
  return {
    name: "playground-css",
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (req.url !== ENDPOINT) return next()
        const send = (status: number, body: unknown) => {
          if (res.writableEnded) return
          res.statusCode = status
          res.setHeader("Content-Type", "application/json")
          res.end(JSON.stringify(body))
        }
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST")
          send(405, { error: "Method not allowed" })
          return
        }
        if (req.headers.origin) {
          const origin = URL.parse(req.headers.origin)
          if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.host !== req.headers.host) {
            send(403, { error: "Cross-origin source writes are not allowed" })
            return
          }
        }
        if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
          send(415, { error: "Expected application/json" })
          return
        }

        const chunks: Buffer[] = []
        let bytes = 0
        req.on("data", (chunk: Buffer) => {
          if (res.writableEnded) return
          bytes += chunk.length
          if (bytes > 1024 * 1024) {
            chunks.length = 0
            send(413, { error: "Request body is too large" })
            return
          }
          chunks.push(chunk)
        })
        req.on("error", () => send(400, { error: "Incomplete request body" }))
        req.on("end", () => {
          if (res.writableEnded) return
          let payload: unknown
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          } catch {
            send(400, { error: "Invalid JSON" })
            return
          }

          if (
            typeof payload !== "object" ||
            payload === null ||
            !("edits" in payload) ||
            !Array.isArray(payload.edits) ||
            !payload.edits.every(isEdit)
          ) {
            send(400, { error: "Expected an array of CSS edits" })
            return
          }

          // Group by file
          const grouped = new Map<string, Edit[]>()
          const results: Result[] = []
          for (const edit of payload.edits) {
            const abs = resolveCss(edit.file)
            if (!abs) {
              results.push({
                file: edit.file,
                prop: edit.prop,
                ok: false,
                error: "CSS file is outside the component roots or does not exist",
              })
              continue
            }
            if (!grouped.has(abs)) grouped.set(abs, [])
            grouped.get(abs)!.push(edit)
          }

          for (const [abs, edits] of grouped) {
            const name = path.basename(abs)
            if (!fs.existsSync(abs)) {
              for (const e of edits) results.push({ file: name, prop: e.prop, ok: false, error: "File not found" })
              continue
            }

            try {
              const content = fs.readFileSync(abs, "utf-8")
              const applied = applyEdits(content, edits)
              results.push(...applied.results)

              if (applied.results.some((r) => r.ok)) {
                fs.writeFileSync(abs, applied.content, "utf-8")
              }
            } catch (err) {
              for (const e of edits) results.push({ file: name, prop: e.prop, ok: false, error: String(err) })
            }
          }

          send(200, { results })
        })
      })
    },
  }
}

function isEdit(value: unknown): value is Edit {
  return (
    typeof value === "object" &&
    value !== null &&
    "file" in value &&
    typeof value.file === "string" &&
    value.file.length > 0 &&
    "anchor" in value &&
    typeof value.anchor === "string" &&
    value.anchor.length > 0 &&
    "prop" in value &&
    typeof value.prop === "string" &&
    /^-{0,2}[a-zA-Z_][a-zA-Z0-9_-]*$/.test(value.prop) &&
    "value" in value &&
    typeof value.value === "string"
  )
}

function resolveCss(name: string) {
  if (/[\\/:\0]/.test(name) || path.extname(name).toLowerCase() !== ".css") return
  for (const root of roots) {
    try {
      const file = fs.realpathSync(path.join(root, name))
      const relative = path.relative(fs.realpathSync(root), file)
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
      if (fs.statSync(file).isFile()) return file
    } catch {
      continue
    }
  }
}
