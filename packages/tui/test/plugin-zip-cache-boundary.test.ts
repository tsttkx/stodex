import { expect, test } from "bun:test"
import { zipSync } from "fflate"
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { parseZipModes, unzipFile } from "../src-claude/utils/dxt/zip"
import { createZipFromDirectory, extractZipToDirectory } from "../src-claude/utils/plugins/zipCache"
import "../src-claude/stodex/runtime"

test("the native archive boundary reuses the complete shared decoder", async () => {
  const mirror = await import("../src-ccb/utils/dxt/zip")
  expect(unzipFile).toBe(mirror.unzipFile)
  expect(parseZipModes).toBe(mirror.parseZipModes)
})

test("native and mirrored ZIP caches round-trip real nested plugin files and stored mode bits", async () => {
  const mirror = await import("../src-ccb/utils/plugins/zipCache")
  await withArchiveFixture(async (directory) => {
    const source = join(directory, "source")
    await mkdir(join(source, "hooks"), { recursive: true })
    await mkdir(join(source, ".git"), { recursive: true })
    await Bun.write(join(source, "hooks", "run.sh"), "#!/bin/sh\nprintf fixture\n")
    await Bun.write(join(source, ".plugin.json"), '{"name":"fixture"}')
    await Bun.write(join(source, "说明.md"), "插件正文\n")
    await Bun.write(join(source, "binary.dat"), new Uint8Array([0, 255, 128, 65]))
    await Bun.write(join(source, ".git", "excluded"), "not a plugin file")
    await chmod(join(source, "hooks", "run.sh"), 0o755)
    const originalMode = (await stat(join(source, "hooks", "run.sh"))).mode & 0xffff

    for (const implementation of [
      { name: "native", create: createZipFromDirectory, extract: extractZipToDirectory },
      { name: "mirror", create: mirror.createZipFromDirectory, extract: mirror.extractZipToDirectory },
    ]) {
      const data = await implementation.create(source)
      expect(Array.from(data.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04])
      const files = await unzipFile(Buffer.from(data))
      expect(Object.keys(files).sort()).toEqual([".plugin.json", "binary.dat", "hooks/run.sh", "说明.md"])
      expect(new TextDecoder().decode(files["说明.md"])).toBe("插件正文\n")
      expect(files["binary.dat"]).toEqual(new Uint8Array([0, 255, 128, 65]))
      expect(parseZipModes(data)["hooks/run.sh"]).toBe(originalMode)

      const archive = join(directory, `${implementation.name}.zip`)
      const destination = join(directory, `${implementation.name}-extracted`)
      await Bun.write(archive, data)
      await implementation.extract(archive, destination)
      expect(await Bun.file(join(destination, "hooks", "run.sh")).text()).toBe("#!/bin/sh\nprintf fixture\n")
      expect(await Bun.file(join(destination, ".plugin.json")).text()).toBe('{"name":"fixture"}')
      expect(new Uint8Array(await Bun.file(join(destination, "binary.dat")).arrayBuffer())).toEqual(
        new Uint8Array([0, 255, 128, 65]),
      )
      expect(await Bun.file(join(destination, ".git", "excluded")).exists()).toBe(false)
      if (process.platform !== "win32") {
        expect((await stat(join(destination, "hooks", "run.sh"))).mode & 0o777).toBe(0o755)
      }
    }
  })
})

test("Unix executable ZIP attributes survive parsing and extraction on supported filesystems", async () => {
  await withArchiveFixture(async (directory) => {
    const data = zipSync({
      "hooks/run.sh": [new TextEncoder().encode("#!/bin/sh\nprintf fixture\n"), { os: 3, attrs: 0o100755 << 16 }],
      "readme.md": [new TextEncoder().encode("Fixture"), { os: 3, attrs: 0o100644 << 16 }],
    })
    expect(parseZipModes(data)).toEqual({ "hooks/run.sh": 0o100755, "readme.md": 0o100644 })
    const archive = join(directory, "unix.zip")
    const destination = join(directory, "extracted")
    await Bun.write(archive, data)
    await extractZipToDirectory(archive, destination)
    expect(await Bun.file(join(destination, "hooks", "run.sh")).text()).toBe("#!/bin/sh\nprintf fixture\n")
    if (process.platform !== "win32") {
      expect((await stat(join(destination, "hooks", "run.sh"))).mode & 0o777).toBe(0o755)
    }
  })
})

test.each(["../escape.txt", "nested/../../escape.txt", "..\\escape.txt", "nested/..\\escape.txt", "/absolute.txt"])(
  "actual ZIP decoder rejects unsafe member %s",
  async (name) => {
    const data = zipSync({ [name]: new TextEncoder().encode("unsafe") }, { level: 0 })
    await expect(unzipFile(Buffer.from(data))).rejects.toThrow("Unsafe file path detected")
  },
)

test("ZIP validation rejects an archive before extracting any of its valid or escaping files", async () => {
  await withArchiveFixture(async (directory) => {
    const archive = join(directory, "unsafe.zip")
    const destination = join(directory, "extracted")
    await Bun.write(
      archive,
      zipSync(
        {
          "valid.txt": new TextEncoder().encode("valid"),
          "../escape.txt": new TextEncoder().encode("unsafe"),
        },
        { level: 0 },
      ),
    )
    await expect(extractZipToDirectory(archive, destination)).rejects.toThrow("Unsafe file path detected")
    expect(await Bun.file(join(destination, "valid.txt")).exists()).toBe(false)
    expect(await Bun.file(join(directory, "escape.txt")).exists()).toBe(false)
  })
})

test("existing decoder rejects corrupt data and excessive compression while retaining empty ZIP support", async () => {
  await expect(unzipFile(Buffer.from("not a zip archive"))).rejects.toThrow()
  await expect(unzipFile(Buffer.from(zipSync({ "oversized.txt": new Uint8Array(1024 * 1024) })))).rejects.toThrow(
    "Suspicious compression ratio",
  )
  expect(await unzipFile(Buffer.from(zipSync({})))).toEqual({})
})

async function withArchiveFixture(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(import.meta.dir, ".tmp-plugin-zip-"))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
