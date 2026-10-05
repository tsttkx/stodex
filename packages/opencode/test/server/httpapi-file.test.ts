import { afterEach, describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import path from "path"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { FilePaths } from "../../src/server/routes/instance/httpapi/groups/file"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { pollWithTimeout } from "../lib/effect"

const context = Context.empty() as Context.Context<unknown>

function request(route: string, directory: string, query?: Record<string, string>) {
  const url = new URL(`http://localhost${route}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    url.searchParams.set(key, value)
  }
  return HttpApiApp.webHandler().handler(
    new Request(url, {
      headers: {
        "x-opencode-directory": directory,
      },
    }),
    context,
  )
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("file HttpApi", () => {
  for (const content of ["  first\n\tsecond\n\n", " \t\r\n", "\ufeff  leading BOM\n"]) {
    test(`preserves file text exactly: ${JSON.stringify(content)}`, async () => {
      await using tmp = await tmpdir({ git: true })
      await Bun.write(path.join(tmp.path, "content.txt"), content)
      const response = await request(FilePaths.content, tmp.path, { path: "content.txt" })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ type: "text", content })
    })
  }

  for (const bytes of [
    new Uint8Array([0xff, 0xfe, 0x41]),
    new Uint8Array([0xc3, 0x28]),
    new Uint8Array([0x61, 0, 0x62]),
  ]) {
    test(`returns binary bytes without a decoding failure: ${Buffer.from(bytes).toString("hex")}`, async () => {
      await using tmp = await tmpdir({ git: true })
      await Bun.write(path.join(tmp.path, "content.bin"), bytes)
      const response = await request(FilePaths.content, tmp.path, { path: "content.bin" })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        type: "binary",
        content: Buffer.from(bytes).toString("base64"),
        encoding: "base64",
      })
    })
  }

  test("serves read endpoints", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "hello.txt"), "hello")

    const [list, content, status] = await Promise.all([
      request(FilePaths.list, tmp.path, { path: "." }),
      request(FilePaths.content, tmp.path, { path: "hello.txt" }),
      request(FilePaths.status, tmp.path),
    ])

    expect(list.status).toBe(200)
    expect(await list.json()).toContainEqual(
      expect.objectContaining({ name: "hello.txt", path: "hello.txt", type: "file" }),
    )

    expect(content.status).toBe(200)
    expect(await content.json()).toMatchObject({ type: "text", content: "hello" })

    expect(status.status).toBe(200)
    expect(await status.json()).toEqual([])
  })

  test("serves search endpoints", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "hello.txt"), "needle")

    const [text, symbols] = await Promise.all([
      request(FilePaths.findText, tmp.path, { pattern: "needle" }),
      request(FilePaths.findSymbol, tmp.path, { query: "hello" }),
    ])
    const files = await Effect.runPromise(
      pollWithTimeout(
        Effect.promise(async () => {
          const response = await request(FilePaths.findFile, tmp.path, { query: "hello", type: "file" })
          const body = await response.json()
          return body.includes("hello.txt") ? { response, body } : undefined
        }),
        "file search index was not ready",
      ),
    )

    expect(text.status).toBe(200)
    expect(await text.json()).toContainEqual(expect.objectContaining({ line_number: 1 }))

    expect(files.response.status).toBe(200)
    expect(files.body).toContain("hello.txt")

    expect(symbols.status).toBe(200)
    expect(await symbols.json()).toEqual([])
  })
})
