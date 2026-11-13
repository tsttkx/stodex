import { sentryVitePlugin } from "@sentry/vite-plugin"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { defineConfig, type Connect } from "vite"
import desktopPlugin from "./vite"

function htmlPreviewAssets(directory: string): Connect.NextHandleFunction {
  return (request, response, next) => {
    const url = request.url?.split("?", 1)[0]
    if (url !== "/stodex-html-preview.html" && url !== "/stodex-html-preview.js") return next()
    if (request.method !== "GET" && request.method !== "HEAD") return next()
    const document = url.endsWith(".html")
    // Serve the preview host itself. Vite's SPA fallback must never receive its policy.
    void readFile(path.join(directory, url.slice(1))).then((bytes) => {
      response.setHeader("Cache-Control", "no-store")
      response.setHeader("Content-Type", document ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8")
      if (document) {
        response.setHeader("X-Stodex-HTML-Preview", "isolated-document")
        response.setHeader("Content-Security-Policy", [
          "default-src 'none'",
          "script-src 'unsafe-inline' http: https: data: blob:",
          "style-src 'unsafe-inline' http: https: data:",
          "img-src http: https: data: blob:",
          "font-src http: https: data:",
          "media-src http: https: data: blob:",
          "connect-src http: https: data:",
          "frame-src 'self' http: https: about:",
          "base-uri 'none'",
          "form-action 'none'",
        ].join("; "))
      }
      response.end(request.method === "HEAD" ? undefined : bytes)
    }, next)
  }
}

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
          assets: "./dist/**",
          filesToDeleteAfterUpload: "./dist/**/*.map",
        },
      })
    : false

export default defineConfig({
  plugins: [
    desktopPlugin,
    sentry,
    {
      name: "stodex-html-preview",
      configureServer(server) {
        server.middlewares.use(htmlPreviewAssets(server.config.publicDir))
      },
      configurePreviewServer(server) {
        server.middlewares.use(htmlPreviewAssets(path.resolve(server.config.root, server.config.build.outDir)))
      },
    },
  ],
  server: {
    host: "0.0.0.0",
    allowedHosts: true,
    port: 3000,
  },
  build: {
    target: "esnext",
    sourcemap: true,
  },
})
