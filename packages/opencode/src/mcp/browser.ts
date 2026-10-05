import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Context, Effect, Layer } from "effect"
import open from "open"

export interface Interface {
  readonly open: (url: string) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpBrowser") {}

const layer = Layer.succeed(
  Service,
  Service.of({
    open: Effect.fn("McpBrowser.open")(function* (url: string) {
      const subprocess = yield* Effect.tryPromise({
        try: () => open(url),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      yield* Effect.callback<void, Error>((resume) => {
        const cleanup = () => {
          clearTimeout(timer)
          subprocess.off("error", finish)
          subprocess.off("exit", onExit)
        }
        const finish = (error?: Error) => {
          cleanup()
          resume(error ? Effect.fail(error) : Effect.void)
        }
        const onExit = (code: number | null) => {
          if (code === null || code === 0) return
          finish(new Error(`Browser open failed with exit code ${code}`))
        }
        const timer = setTimeout(finish, 500)
        subprocess.on("error", finish)
        subprocess.on("exit", onExit)
        return Effect.sync(cleanup)
      })
    }),
  }),
)

export const node = LayerNode.make({ service: Service, layer, deps: [] })

export * as McpBrowser from "./browser"
