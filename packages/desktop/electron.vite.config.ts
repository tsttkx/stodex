import { sentryVitePlugin } from "@sentry/vite-plugin"
import { defineConfig } from "electron-vite"
import appPlugin from "@stodex-ai/app/vite"

const nodePtyPkg = `@lydell/node-pty-${process.platform}-${process.arch}`

const channel = (() => {
  const raw = process.env.STODEX_CHANNEL
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  if (process.env.STODEX_CHANNEL === "latest") return "prod"
  return "dev"
})()

const sentry =
  process.env.SENTRY_AUTH_TOKEN && process.env.SENTRY_ORG && process.env.SENTRY_PROJECT
    ? sentryVitePlugin({
        authToken: process.env.SENTRY_AUTH_TOKEN,
        org: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        telemetry: false,
        release: {
          name: process.env.SENTRY_RELEASE ?? process.env.VITE_SENTRY_RELEASE,
        },
        sourcemaps: {
          assets: "./out/renderer/**",
          filesToDeleteAfterUpload: "./out/renderer/**/*.map",
        },
      })
    : false

export default defineConfig({
  main: {
    define: {
      "import.meta.env.STODEX_CHANNEL": JSON.stringify(channel),
      "import.meta.env.STODEX_WINDOWS_PUBLISHER": JSON.stringify(process.env.STODEX_WINDOWS_PUBLISHER?.trim() ?? ""),
      "import.meta.env.STODEX_DESKTOP_UNSIGNED": JSON.stringify(process.env.STODEX_DESKTOP_UNSIGNED === "1"),
      "import.meta.env.STODEX_SIGNED_UPDATES": JSON.stringify(
        channel === "prod" && process.env.STODEX_DESKTOP_UNSIGNED === "1" && process.env.STODEX_SIGNED_UPDATES === "1",
      ),
    },
    build: {
      rollupOptions: {
        input: { index: "src/main/index.ts" },
        // Keep this identical to electron-vite's Node 20.11+ shim. Its regex insertion can
        // corrupt bundled TypeScript, while a Rollup banner places the shim safely.
        output: {
          banner: `
// -- CommonJS Shims --
import __cjs_mod__ from 'node:module';
const __filename = import.meta.filename;
const __dirname = import.meta.dirname;
const require = __cjs_mod__.createRequire(import.meta.url);
`,
        },
      },
      externalizeDeps: { include: [nodePtyPkg] },
    },
    plugins: [
      {
        name: "stodex:node-pty-narrower",
        enforce: "pre",
        resolveId(id) {
          if (id === "@lydell/node-pty") return nodePtyPkg
        },
      },
    ],
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: "src/preload/index.ts" },
        output: {
          format: "cjs",
          entryFileNames: "[name].js",
        },
      },
    },
  },
  renderer: {
    plugins: [appPlugin, sentry],
    publicDir: "../../../app/public",
    root: "src/renderer",
    build: {
      minify: "esbuild",
      sourcemap: Boolean(sentry),
      rollupOptions: {
        input: {
          main: "src/renderer/index.html",
        },
      },
    },
  },
})
