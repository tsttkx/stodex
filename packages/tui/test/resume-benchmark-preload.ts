import { plugin } from "bun"
import { fileURLToPath } from "node:url"

// Keep the renderer and fixture identical. Replace the entire resume navigation,
// state hydration, bootstrap, and runtime modules with their committed versions;
// reversing selected lines would miss the other local resume changes.
export const resumeBenchmarkBaseline = "1d6a811fe89fc3de117ec36f8f31aeb6796f8390"

if (process.env.STODEX_RESUME_BENCHMARK === "before") {
  const repository = fileURLToPath(new URL("../../../", import.meta.url))
  const sources = new Map(await Promise.all([
    "index.tsx", "state.tsx", "bootstrap.ts", "session-runtime.ts",
  ].map(async (name) => {
    const result = Bun.spawn(["git", "show", `${resumeBenchmarkBaseline}:packages/tui/src-ink/${name}`], {
      cwd: repository,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [contents, error, status] = await Promise.all([
      new Response(result.stdout).text(), new Response(result.stderr).text(), result.exited,
    ])
    if (status !== 0) throw new Error(`Cannot load resume baseline ${name}: ${error}`)
    return [name, contents] as const
  })))
  plugin({
    name: "resume-committed-baseline",
    setup(build) {
      build.onLoad({ filter: /src-ink[\\/](index\.tsx|state\.tsx|bootstrap\.ts|session-runtime\.ts)$/ }, ({ path }) => {
        const name = path.split(/[\\/]/).at(-1)!
        const contents = sources.get(name)
        if (!contents) throw new Error(`Missing resume baseline module ${name}`)
        return { contents, loader: name.endsWith(".tsx") ? "tsx" : "ts" }
      })
    },
  })
}
