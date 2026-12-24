import { execFile } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type { Configuration } from "electron-builder"
import { releaseSource, requireWindowsSigner } from "./release-source"

const execFileAsync = promisify(execFile)
const packageDir = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(packageDir, "../..")
const signScript = path.join(rootDir, "script", "sign-windows.ps1")
// The Electron 42 packaging update briefly installed Linux launchers/icons under
// "stodex-desktop". Keep that hidden desktop entry around so existing GNOME/KDE
// pins still resolve after the canonical app id changes back to ai.stodex.desktop.
const legacyDesktopEntry = path.join(packageDir, "resources", "linux", "stodex-desktop.desktop")
const legacyDesktopEntryFpm = `${legacyDesktopEntry}=/usr/share/applications/stodex-desktop.desktop`

async function signWindows(configuration: { path: string }) {
  if (unsigned) return
  if (process.platform !== "win32") throw new Error("Windows release signing requires a Windows host.")
  requireWindowsSigner(process.env)

  await execFileAsync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", signScript, configuration.path],
    { cwd: rootDir },
  )
}

const channel = (() => {
  const raw = process.env.STODEX_CHANNEL
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  if (raw === "latest") return "prod"
  return "dev"
})()

const APP_IDS = {
  dev: "ai.stodex.desktop.dev",
  beta: "ai.stodex.desktop.beta",
  prod: "ai.stodex.desktop",
} as const

const unsigned = process.env.STODEX_DESKTOP_UNSIGNED === "1" || channel === "dev"

const getBase = (appId: string): Configuration => ({
  artifactName: "stodex-desktop-${os}-${arch}.${ext}",
  directories: {
    output: "dist",
    buildResources: "resources",
  },
  // Linux launchers are .desktop files, so this is the desktop file name,
  // not just the app id. For prod, app id "ai.stodex.desktop" becomes
  // "ai.stodex.desktop.desktop".
  // https://developer.gnome.org/documentation/guidelines/maintainer/integrating.html
  // https://www.electron.build/docs/linux/
  extraMetadata: {
    desktopName: `${appId}.desktop`,
    ...(process.env.STODEX_VERSION ? { version: process.env.STODEX_VERSION } : {}),
  },
  files: ["out/**/*", "!out/**/*.map"],
  extraResources: [
    {
      from: "../schema/node_modules/chinese-conv",
      to: "licenses/chinese-conv",
      filter: ["LICENSE", "LICENSE-tongwen-dict"],
    },
    ...(process.platform === "win32" && process.arch === "x64" && process.env.STODEX_DESKTOP_TRANSCRIPTION
      ? [{
          from: process.env.STODEX_DESKTOP_TRANSCRIPTION,
          to: "transcription",
          filter: ["whisper-cli.exe", "whisper.dll", "ggml.dll", "ggml-cpu.dll", "ggml-base.dll", "ggml-base.bin",
            "whisper-LICENSE", "whisper.cpp-LICENSE", "ggml-LICENSE"],
        }]
      : []),
    {
      from: "../stodex/node_modules/@hyzyla/pdfium",
      to: "licenses/pdfium",
      filter: ["LICENSE.md", "THIRD_PARTY_NOTICES.md"],
    },
    {
      from: "../stodex/node_modules/music-metadata",
      to: "licenses/music-metadata",
      filter: ["LICENSE.txt"],
    },
    {
      from: `resources/stodex-cli${process.platform === "win32" ? ".exe" : ""}`,
      to: `stodex-cli${process.platform === "win32" ? ".exe" : ""}`,
    },
    {
      from: "resources/icons/",
      to: "icons/",
      filter: ["icon.png", "dock.png"],
    },
  ],
  mac: {
    category: "public.app-category.developer-tools",
    icon: `resources/icons/icon.png`,
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "resources/entitlements.plist",
    entitlementsInherit: "resources/entitlements.plist",
    ...(unsigned ? { identity: "-" } : {}),
    notarize: !unsigned,
    target: ["dmg", "zip"],
  },
  dmg: {
    sign: !unsigned,
  },
  protocols: {
    name: "Stodex",
    schemes: ["stodex"],
  },
  win: {
    icon: `resources/icons/icon.png`,
    signtoolOptions: {
      sign: signWindows,
      ...(!unsigned && process.env.STODEX_WINDOWS_PUBLISHER
        ? { publisherName: [process.env.STODEX_WINDOWS_PUBLISHER] }
        : {}),
    },
    target: ["nsis"],
    verifyUpdateCodeSignature: !unsigned,
  },
  nsis: {
    include: "resources/update-staging.nsh",
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    perMachine: false,
    deleteAppDataOnUninstall: false,
  },
  linux: {
    icon: `resources/icons`,
    category: "Development",
    executableName: appId,
    desktop: {
      entry: {
        // Match the installed .desktop file and hicolor icon basename so
        // Linux shells can associate the running Electron window with its launcher.
        StartupWMClass: appId,
      },
    },
    target: ["AppImage", "deb", "rpm"],
  },
})

function getConfig() {
  if (process.platform === "win32" && !unsigned) requireWindowsSigner(process.env)
  const appId = APP_IDS[channel]
  const base = getBase(appId)

  switch (channel) {
    case "dev": {
      return {
        ...base,
        appId,
        productName: "Stodex Dev",
        rpm: { packageName: "stodex-dev" },
      }
    }
    case "beta": {
      return {
        ...base,
        appId,
        productName: "Stodex Beta",
        protocols: { name: "Stodex Beta", schemes: ["stodex"] },
        publish: releaseSource(channel),
        rpm: { packageName: "stodex-beta" },
      }
    }
    case "prod": {
      return {
        ...base,
        appId,
        productName: "Stodex",
        protocols: { name: "Stodex", schemes: ["stodex"] },
        publish: releaseSource(channel),
        deb: { fpm: [legacyDesktopEntryFpm] },
        rpm: { packageName: "stodex", fpm: [legacyDesktopEntryFpm] },
      }
    }
  }
}

export default getConfig()
