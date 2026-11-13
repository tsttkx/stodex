import { Context, Effect, Layer, Schema } from "effect"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"

export class FileActionError extends Schema.TaggedErrorClass<FileActionError>()("NativeFileActionError", {
  reason: Schema.Literals(["invalid", "missing", "failed"]),
  message: Schema.String,
}) {}

export function make(launch: (target: string, action: "open" | "reveal") => Promise<unknown>) {
  return {
    open: (input: { path: string; action: "open" | "reveal" }) =>
      Effect.suspend(() => {
        if (!path.isAbsolute(input.path) || input.path.includes("\0"))
          return Effect.fail(new FileActionError({ reason: "invalid", message: "Use an absolute local file path." }))
        return Effect.tryPromise({
          try: async () => {
            const target = await realpath(input.path)
            const info = await stat(target)
            if (!info.isFile() && !info.isDirectory()) throw new Error("This path is not a file or folder.")
            await launch(input.action === "reveal" ? path.dirname(target) : target, input.action)
          },
          catch: (error) =>
            new FileActionError({
              reason:
                error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT"
                  ? "missing"
                  : "failed",
              message: error instanceof Error ? error.message : String(error),
            }),
        })
      }),
  }
}

export class Service extends Context.Service<Service, ReturnType<typeof make>>()("@stodex/NativeFileActions") {}

export const layer = Layer.sync(Service, () =>
  make(async (target, action) => {
    if (process.platform === "win32" && action === "reveal") {
      const { spawn } = await import("node:child_process")
      await new Promise<void>((resolve, reject) => {
        // Explorer is a GUI app; hiding its window can hide the requested folder too.
        const child = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"), [target], {
          stdio: "ignore",
        })
        child.once("error", reject)
        child.once("spawn", () => {
          child.unref()
          resolve()
        })
      })
      return
    }
    const { default: open } = await import("open")
    await open(target, { wait: false })
  }),
)

export * as NativeFileActions from "./native-file-actions"
