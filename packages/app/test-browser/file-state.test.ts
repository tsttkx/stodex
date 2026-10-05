import { beforeAll, expect, mock, test } from "bun:test"
import { createMemo, createRoot, createSignal } from "solid-js"
import { ServerScope } from "../src/utils/server-scope"

const context = { init: (): unknown => undefined }
const [directory, setDirectory] = createSignal("/file-state")
let files: typeof import("../src/context/file")

beforeAll(async () => {
  mock.module("@opencode-ai/ui/context", () => ({
    createSimpleContext: (input: { name: string; init: () => unknown }) => {
      if (input.name === "File") context.init = input.init
      return { use: () => undefined, provider: () => undefined }
    },
  }))
  mock.module("@/context/platform", () => ({ usePlatform: () => ({ platform: "web" }) }))
  mock.module("@solidjs/router", () => ({
    useParams: () => ({}),
    useLocation: () => ({ pathname: "", query: {} }),
    useNavigate: () => () => undefined,
    useSearchParams: () => [{}, () => undefined],
  }))
  mock.module("@/context/sdk", () => ({
    useSDK: () => () => ({
      directory: directory(),
      client: {
        file: { read: async () => ({ data: { type: "text", content: "fixture" } }), list: async () => ({ data: [] }) },
      },
      event: { listen: () => () => undefined },
    }),
  }))
  mock.module("@/context/sync", () => ({ useSync: () => undefined }))
  mock.module("@/context/server-sdk", () => ({ useServerSDK: () => () => ({ scope: ServerScope.local }) }))
  mock.module("@/context/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))
  mock.module("@/context/layout", () => ({ useLayout: () => ({ tabs: () => ({ all: () => [] }) }) }))
  mock.module("@/utils/toast", () => ({ showToast: () => undefined }))
  files = await import("../src/context/file")
})

test.each(["constructor", "__proto__", "toString"])(
  "file state loads prototype-named file %s after directory changes",
  async (name) => {
    const state = createRoot((dispose) => {
      const file = context.init() as ReturnType<typeof files.useFile>
      return { dispose, file, content: createMemo(() => file.get(name)?.content?.content) }
    })
    try {
      for (const next of ["first", "second"]) {
        setDirectory(`/file-state-${name}-${next}`)
        expect(state.file.get(name)).toBeUndefined()
        await state.file.load(name)
        expect(state.file.get(name)).toMatchObject({
          path: name,
          loaded: true,
          loading: false,
          content: { content: "fixture" },
        })
        expect(state.content()).toBe("fixture")
      }
    } finally {
      state.dispose()
    }
  },
)
