import path from "node:path"

const input = JSON.parse(process.argv[2]) as {
  tool: "webfetch" | "hook"
  mode: "host" | "release"
  outdir: string
}
const built = await Bun.build({
  entrypoints: [
    path.join(import.meta.dir, input.tool === "webfetch" ? "../fixtures/webfetch-lazy.ts" : "hook-http-startup.ts"),
  ],
  target: "bun",
  format: "esm",
  minify: true,
  splitting: input.mode === "host",
  conditions: input.mode === "host" ? ["browser"] : ["bun", "node"],
  external: ["node-gyp"],
  ...(input.mode === "host"
    ? { outdir: input.outdir }
    : {
        compile: {
          outfile: path.join(input.outdir, input.tool + (process.platform === "win32" ? ".exe" : "")),
          autoloadBunfig: false,
          autoloadDotenv: false,
          autoloadTsconfig: false,
          autoloadPackageJson: false,
        },
      }),
  plugins: [
    {
      name: "observe-deferred-startup-module",
      setup(build) {
        build.onLoad(
          { filter: input.tool === "webfetch" ? /[\\/]tool[\\/]web-content\.ts$/ : /[\\/]hook[\\/]http\.ts$/ },
          async (args) => ({
            loader: "ts",
            contents:
              (input.tool === "webfetch"
                ? 'if (!process.env.STODEX_TEST_ALLOW_WEB_CONVERTERS) throw new Error("Converters loaded before first use");\n'
                : 'if (process.env.STODEX_HOOK_TRANSPORT_STAGE !== "execute") throw new Error("HTTP transport evaluated before an HTTP hook executed"); process.env.STODEX_HOOK_TRANSPORT_LOADED = "1";\n') +
              (await Bun.file(args.path).text()),
          }),
        )
      },
    },
  ],
})
if (!built.success) {
  console.error(built.logs.map(String).join("\n"))
  process.exit(1)
}
