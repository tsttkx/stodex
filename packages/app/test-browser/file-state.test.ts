import { beforeAll, expect, mock, test } from "bun:test"
import { createComponent, createMemo, createSignal, type Accessor } from "solid-js"
import { render } from "solid-js/web"
import { MemoryRouter } from "@solidjs/router"
import { ServerScope } from "../src/utils/server-scope"

const context = { init: (): unknown => undefined }
const [directory, setDirectory] = createSignal("/file-state")
let files: typeof import("../src/context/file")

beforeAll(async () => {
  mock.module("@stodex-ai/ui/context", () => ({
    createSimpleContext: (input: { name: string; init: () => unknown }) => {
      if (input.name === "File") context.init = input.init
      return { use: () => undefined, provider: () => undefined }
    },
  }))
  mock.module("@/context/platform", () => ({ usePlatform: () => ({ platform: "web" }) }))
  mock.module("@/context/sdk", () => ({
    useSDK: () => () => ({
      directory: directory(),
      client: {
        file: { read: async () => ({ data: { type: "text", content: "fixture" } }), list: async () => ({ data: [] }) },
      },
      event: { listen: () => () => undefined },
    }),
  }))
  mock.module("@/context/sync", () => ({
    useSync: () => () => ({
      data: {
        path: {
          directory: directory(),
          directoryStatus: "available",
          worktree: directory(),
          home: "/fixture-home",
          state: "/fixture-state",
          config: "/fixture-config",
        },
      },
    }),
  }))
  mock.module("@/context/server-sdk", () => ({ useServerSDK: () => () => ({ scope: ServerScope.local }) }))
  mock.module("@/context/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))
  mock.module("@/context/layout", () => ({ useLayout: () => ({ tabs: () => ({ all: () => [] }) }) }))
  mock.module("@/utils/toast", () => ({ showToast: () => undefined }))
  files = await import("../src/context/file")
})

test.each(["constructor", "__proto__", "toString"])(
  "file state loads prototype-named file %s after directory changes",
  async (name) => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const state: { file?: ReturnType<typeof files.useFile>; content?: Accessor<string | undefined> } = {}
    // File's navigation guard requires the same real Router owner as the app.
    const dispose = render(
      () =>
        createComponent(MemoryRouter, {
          root: () => {
            const file = context.init() as ReturnType<typeof files.useFile>
            state.file = file
            state.content = createMemo(() => file.get(name)?.content?.content)
            return undefined
          },
        }),
      container,
    )
    try {
      const file = state.file
      const content = state.content
      if (!file || !content) throw new Error("File context was not mounted within MemoryRouter")
      for (const next of ["first", "second"]) {
        setDirectory(`/file-state-${name}-${next}`)
        expect(file.get(name)).toBeUndefined()
        await file.load(name)
        expect(file.get(name)).toMatchObject({
          path: name,
          loaded: true,
          loading: false,
          content: { content: "fixture" },
        })
        expect(content()).toBe("fixture")
      }
    } finally {
      dispose()
      container.remove()
    }
  },
)
