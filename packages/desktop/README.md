# Stodex Desktop

Windows and macOS clients built with Electron. The renderer imports the same
`@stodex-ai/app` components, styles and timeline implementation as the Web client.
`Platform.interface = "web"` selects that interface while `Platform.platform =
"desktop"` retains native dialogs, per-window storage, menus and OS integration.

The existing Stodex engine runs as a separately compiled Bun executable. Its
desktop entry retains the same server, Session host, MCP computer-control and
workflow/code workers without bundling the interactive terminal renderer. It binds
only to loopback with a fresh password, and closes gracefully when its parent
stdin pipe closes. Electron's Node main process does not load Bun-only modules.
The shared S in `packages/app/public/favicon-v3.svg` supplies every desktop icon.

Desktop uses the same local Stodex data and configuration directories as Web.
CLI, Web and desktop default to the same `stodex.db`, including source builds.
An explicit `STODEX_DB` remains authoritative for intentionally separate stores.
Existing `stodex-local.db` data must be migrated with its SQLite WAL before the
first launch with the shared filename. Isolated automated test profiles use their own
directories and an in-memory database, so they never display personal history.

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
`STODEX_DESKTOP_UNSIGNED=1` before building and packaging. Windows review builds
only notify about updates. Public Windows builds without Authenticode also
require the signed update manifest procedure below. Public macOS distribution
requires Apple Developer ID and notarization credentials.

### Local Windows x64 acceptance

Use the same process environment for compiling the CLI, building the Electron
bundle and packaging it. Use a fresh output path and a new evidence directory
on each run. The example assumes a previous packaged version exists locally.

```powershell
$env:STODEX_CHANNEL = "prod"
$env:STODEX_VERSION = "1.17.18"
$env:STODEX_DESKTOP_UNSIGNED = "1"
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
$output = "dist/release-" + $env:STODEX_VERSION
$evidence = Join-Path $env:TEMP ("stodex-acceptance-" + [guid]::NewGuid())
bun run build
bun run package:win --x64 --publish never "--config.directories.output=$output"
bun run review:windows $output $evidence
$env:STODEX_ELECTRON_EXECUTABLE = Join-Path $evidence "extracted/Stodex.exe"
$env:STODEX_PREVIOUS_EXECUTABLE = (Resolve-Path "dist/ship-1213/win-unpacked/Stodex.exe").Path
$env:STODEX_TEST_UPDATE_CHECK = "1"
bun run test:e2e release-updates.pw.ts
Remove-Item Env:STODEX_TEST_UPDATE_CHECK
bun run test:e2e release-upgrade.pw.ts release-data.pw.ts logging-pipe.pw.ts
```

Stop on a nonzero exit. The verifier checks version resources, the update
manifest, code-signing status, packaged JavaScript, CLI and every extracted file.
It exercises the Electron downloader against a loopback Releases fixture including
interrupted and corrupt downloads. The UI test intercepts only the test process's
updater requests and external link, including the timed startup check. Neither
test runs the installer. Check installation, in-place upgrade and uninstall in
a disposable Windows profile or VM before public distribution.

## Windows installation and updates

The NSIS wizard lets the user choose a dedicated installation directory, such as
`D:\Apps\Stodex`. Changing this directory leaves existing project and user data
in place. Do not select a directory containing other applications or documents.

The production feed is [tsttkx/stodex Releases](https://github.com/tsttkx/stodex/releases).
Beginning with 1.17.20, Windows release clients check anonymously after 15 seconds
and every 10 minutes, authenticate the manifest, then download the stable installer.
A normal exit saves documents and rechecks the file before installing silently.
An explicit restart also reopens the app. A failed save or verification blocks
installation. Older clients on other feeds or in review mode need a one-time
manual upgrade.

### Windows releases with signed update manifests

Build with the production environment above and set `STODEX_SIGNED_UPDATES=1`
before the Electron build. Run `bun scripts/sign-release.ts "$output/latest.yml"`
after packaging, then run the Windows verifier with the same environment.
The release operator needs the original Windows account and machine holding
`%LOCALAPPDATA%\StodexRelease\update-ed25519.dpapi`. Never distribute that file.
Clients embed only the public key. The update signature covers the version,
filename, size and SHA-512. Windows can still show an unknown publisher on
first install. Publish the verified EXE, blockmap and signed manifest together
on a stable GitHub release tagged at the exact build commit.

### Optional Windows Authenticode workflow

Keep the manifest signature for existing 1.17.20 clients when migrating to
Authenticode. Do not publish a release without that signature.

1. Obtain a public-trust Windows code signing certificate. The dedicated
   workflow uses Azure Artifact Signing with GitHub OIDC. Set up the
   `windows-release` environment on the repository, restrict it to
   `terminal-continuity` and require an approver. Configure `AZURE_CLIENT_ID`,
   `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`,
   `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE` and `AZURE_TRUSTED_SIGNING_ENDPOINT`.
   Set the variable `STODEX_WINDOWS_PUBLISHER` to the exact certificate subject
   common name. Changing this identity will prevent existing clients updating.
2. Run **Signed Windows release** on `terminal-continuity` with an increasing
   `X.Y.Z` version. Leave **publish** unchecked. Verify the signed installer,
   first install to a custom directory, in-place update, backup and uninstall
   in a disposable Windows profile. Confirm the verified publisher in Windows.
3. Scope the `STODEX_RELEASES_TOKEN` environment secret to Contents read/write
   for `tsttkx/stodex`. Verify the update manifest signature before publication.
4. Run the same workflow at the reviewed revision with **publish** enabled.
   It rechecks the signed package and stages only `stodex-desktop-win-x64.exe`,
   its `.blockmap` and `latest.yml` as a draft. It compares GitHub's SHA-256
   digests before making the stable release available. Check anonymous access
   to the release and test updating from the previous signed version.
   A failed upload can leave an unpublished draft for manual inspection.

This Windows-only workflow is manually triggered. The general source release
workflow and unsigned desktop CI do not publish Windows installers.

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
