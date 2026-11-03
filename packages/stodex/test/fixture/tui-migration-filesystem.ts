import fs from "node:fs/promises"
import path from "node:path"

export const state = {
  mode: "",
  source: "",
  target: "",
  edited: false,
  entered: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
}

const winner = '{"theme":"concurrent-winner"}'
const edit = '{"theme":"edited-theme","model":"edited/model","custom":{"retained":true}}'

function paused(file: string) {
  const target = state.mode === "source-visible" ? state.source : state.mode === "target-visible" ? state.target : undefined
  return target !== undefined && (file === target || temporaryFor(file, target))
}

function temporaryFor(file: string, target: string) {
  const prefix = `.${path.basename(target)}.`
  return path.dirname(file) === path.dirname(target) && path.basename(file).startsWith(prefix) &&
    /^[0-9a-f-]{36}\.tui-migration\.tmp$/.test(path.basename(file).slice(prefix.length))
}

async function split(handle: Awaited<ReturnType<typeof fs.open>>, text: string | Uint8Array) {
  const bytes = Buffer.from(text)
  const middle = Math.max(1, Math.floor(bytes.length / 2))
  await handle.writeFile(bytes.subarray(0, middle))
  state.entered.resolve()
  await state.release.promise
  await handle.writeFile(bytes.subarray(middle))
}

// Every operation delegates to the real filesystem. Only publication boundaries
// are held or failed in this isolated child; no process-global module is mocked.
export default {
  ...fs,
  open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args)
    const filename = String(args[0])
    return new Proxy(handle, {
      get(target, key) {
        if (key === "writeFile" && paused(filename)) return (text: string | Uint8Array) => split(handle, text)
        if (key === "close" && state.mode === "source-edit" && temporaryFor(filename, state.source)) return async () => {
            if (!state.edited) {
              state.edited = true
              await fs.writeFile(state.source, edit)
            }
            await handle.close()
          }
        const value = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  },
  link: async (...args: Parameters<typeof fs.link>) => {
    if (state.mode === "target-race" && String(args[1]) === state.target) await fs.writeFile(state.target, winner)
    if (state.mode === "backup-race" && String(args[1]).endsWith(".tui-migration.bak"))
      await fs.writeFile(String(args[1]), "concurrent backup retained")
    if (state.mode === "backup-failure" && String(args[1]).endsWith(".tui-migration.bak"))
      throw Object.assign(new Error("Backup unavailable"), { code: "EACCES" })
    return fs.link(...args)
  },
  rename: async (...args: Parameters<typeof fs.rename>) => {
    if (state.mode === "rename-failure" && String(args[1]) === state.source)
      throw Object.assign(new Error("Replacement unavailable"), { code: "EPERM" })
    return fs.rename(...args)
  },
}

// The exact-before implementation writes via Filesystem.write; use the same
// real partial-write gate so the old reader race is independently observable.
export async function writeFile(...args: Parameters<typeof fs.writeFile>) {
  const filename = String(args[0])
  if (state.mode === "target-race" && filename === state.target) await fs.writeFile(state.target, winner)
  if (state.mode === "backup-race" && filename.endsWith(".tui-migration.bak"))
    await fs.writeFile(filename, "concurrent backup retained")
  if (state.mode === "source-edit" && filename === state.source) await fs.writeFile(state.source, edit)
  if (state.mode === "backup-failure" && filename.endsWith(".tui-migration.bak"))
    throw Object.assign(new Error("Backup unavailable"), { code: "EACCES" })
  if (!paused(filename)) return fs.writeFile(...args)
  const handle = await fs.open(filename, "w")
  try {
    await split(handle, args[1] as string | Uint8Array)
  } finally {
    await handle.close()
  }
}
export const chmod = fs.chmod
export const mkdir = fs.mkdir
export const readFile = fs.readFile
export const stat = fs.stat
