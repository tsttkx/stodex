# Stodex Desktop

Windows and macOS clients built with Electron. The renderer imports the same
`@stodex-ai/app` components, styles and timeline implementation as the Web client.
`Platform.interface = "web"` selects that interface while `Platform.platform =
"desktop"` retains native dialogs, per-window storage, menus and OS integration.

The existing Stodex engine runs as a separately compiled Bun executable. It binds
only to loopback with a fresh password, and closes gracefully when its parent
stdin pipe closes. Electron's Node main process does not load Bun-only modules.
The shared S in `packages/app/public/favicon-v3.svg` supplies every desktop icon.

## Development

```bash
bun install
bun run dev
```

## Build

Run these commands from `packages/desktop`. `build` compiles the local engine,
generates the S icons, and builds the renderer. No separate Bun/Node installation
is required by the installed application.

```bash
bun run build
bun run package:win  # on Windows, NSIS installer
bun run package:mac  # on macOS, DMG and ZIP
```

Output is in `dist/`. Build on each target OS; macOS signing and DMG generation
require macOS. `.github/workflows/desktop-build.yml` builds Windows x64 and macOS
arm64/x64 independently, runs desktop checks, and uploads review artifacts without
publishing a release.

For a production-name review build, set `STODEX_CHANNEL=prod` and
`STODEX_DESKTOP_UNSIGNED=1` before building and packaging. Unsigned Windows builds
and ad-hoc-signed macOS builds are review artifacts. Public distribution requires
the appropriate Windows signing and Apple Developer ID/notarization credentials.

## Verification

```bash
bun typecheck
bun test
bun run test:e2e
```

The Electron suite launches isolated profiles and the real compiled local server.
It checks authentication, Web UI rendering and font persistence across relaunch,
then replays 400 formatted turns and streaming deltas to check scrolling, text
selection and reading-position stability. Synthetic transcript fixtures never
call a model provider. Frame callback intervals are diagnostic measurements, not
compositor presentation or a guarantee of zero dropped frames.

Set `STODEX_DESKTOP_TRACE=1` for an opt-in Electron `contentTracing` capture. Keep
performance runs serial and use production bundles. Set
`STODEX_ELECTRON_EXECUTABLE` to the packaged executable to run the same suite
against a packaged app. The test profiles stay under `test-results/desktop`.
