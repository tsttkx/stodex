import { expect, test } from "bun:test"
import type { Configuration } from "electron-builder"
import path from "node:path"

const legacyDesktopEntry = path.join("resources", "linux", "stodex-desktop.desktop")

const channels = [
  { channel: "dev", appId: "ai.stodex.desktop.dev" },
  { channel: "beta", appId: "ai.stodex.desktop.beta" },
  { channel: "prod", appId: "ai.stodex.desktop" },
] as const

for (const channel of channels) {
  test(`uses one Linux desktop identity for ${channel.channel}`, async () => {
    const previous = process.env.STODEX_CHANNEL
    process.env.STODEX_CHANNEL = channel.channel

    const module = await import(`./electron-builder.config.ts?channel=${channel.channel}`)
    const config = module.default as Configuration

    if (previous === undefined) delete process.env.STODEX_CHANNEL
    else process.env.STODEX_CHANNEL = previous

    expect(config.appId).toBe(channel.appId)
    expect(config.extraMetadata?.desktopName).toBe(`${channel.appId}.desktop`)
    expect(config.linux?.executableName).toBe(channel.appId)
    expect(config.linux?.desktop?.entry?.StartupWMClass).toBe(channel.appId)
  })
}

test("keeps a hidden prod launcher for old Linux pins", async () => {
  const previous = process.env.STODEX_CHANNEL
  process.env.STODEX_CHANNEL = "prod"

  const module = await import("./electron-builder.config.ts?compat=prod")
  const config = module.default as Configuration

  if (previous === undefined) delete process.env.STODEX_CHANNEL
  else process.env.STODEX_CHANNEL = previous

  expect(config.deb?.fpm?.[0]).toEndWith(`${legacyDesktopEntry}=/usr/share/applications/stodex-desktop.desktop`)
  expect(config.rpm?.fpm?.[0]).toEndWith(`${legacyDesktopEntry}=/usr/share/applications/stodex-desktop.desktop`)

  const desktop = await Bun.file(legacyDesktopEntry).text()
  expect(desktop).toContain("Exec=/opt/Stodex/ai.stodex.desktop %U")
  expect(desktop).toContain("Icon=ai.stodex.desktop")
  expect(desktop).toContain("StartupWMClass=ai.stodex.desktop")
  expect(desktop).toContain("NoDisplay=true")
})

test("packages Windows and macOS with the shared S icon and a standalone backend", async () => {
  const previous = process.env.STODEX_CHANNEL
  process.env.STODEX_CHANNEL = "prod"
  const module = await import("./electron-builder.config.ts?desktop-platforms=prod")
  const config = module.default as Configuration
  if (previous === undefined) delete process.env.STODEX_CHANNEL
  else process.env.STODEX_CHANNEL = previous
  expect(config.win?.target).toEqual(["nsis"])
  expect(config.mac?.target).toEqual(["dmg", "zip"])
  expect(config.win?.icon).toBe("resources/icons/icon.png")
  expect(config.mac?.icon).toBe("resources/icons/icon.png")
  expect(config.extraResources).toContainEqual({
    from: `resources/stodex-cli${process.platform === "win32" ? ".exe" : ""}`,
    to: `stodex-cli${process.platform === "win32" ? ".exe" : ""}`,
  })
  expect(config.publish).toEqual({ provider: "github", owner: "tsttkx", repo: "stodex", channel: "latest" })
})

test("unsigned review builds keep macOS hardened runtime and skip notarization", async () => {
  const previous = process.env.STODEX_DESKTOP_UNSIGNED
  process.env.STODEX_DESKTOP_UNSIGNED = "1"
  const module = await import("./electron-builder.config.ts?unsigned-review=1")
  const config = module.default as Configuration
  if (previous === undefined) delete process.env.STODEX_DESKTOP_UNSIGNED
  else process.env.STODEX_DESKTOP_UNSIGNED = previous
  expect(config.mac?.identity).toBe("-")
  expect(config.mac?.hardenedRuntime).toBe(true)
  expect(config.mac?.notarize).toBe(false)
  expect(config.dmg?.sign).toBe(false)
})
