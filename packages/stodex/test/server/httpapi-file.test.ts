import { afterEach, describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import path from "path"
import fs from "node:fs/promises"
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
        "x-stodex-directory": directory,
      },
    }),
    context,
  )
}

function save(directory: string, file: string, content: string, expectedContent: string) {
  return HttpApiApp.webHandler().handler(
    new Request(`http://localhost${FilePaths.content}`, {
      method: "PUT",
      headers: { "x-stodex-directory": directory, "Content-Type": "application/json" },
      body: JSON.stringify({ path: file, content, expectedContent }),
    }),
    context,
  )
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("file HttpApi", () => {
  test("saves nested UTF-8 text exactly, including empty content, BOM and CRLF", async () => {
    await using tmp = await tmpdir({ git: true })
    const name = "nested/文件.txt"
    await Bun.write(path.join(tmp.path, name), "original")
    for (const [base, next] of [
      ["original", "\ufeffnext\r\n\tline\r\n"],
      ["\ufeffnext\r\n\tline\r\n", ""],
    ]) {
      const response = await save(
        tmp.path,
        process.platform === "win32" ? name.replace(/\//g, "\\") : name,
        next!,
        base!,
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ type: "text", content: next })
      expect(Buffer.from(await Bun.file(path.join(tmp.path, name)).arrayBuffer())).toEqual(Buffer.from(next!))
    }
  })

  test("rejects stale saves and serializes concurrent edits without overwriting a winner", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "a.txt"), "base")
    const responses = await Promise.all([
      save(tmp.path, "a.txt", "one", "base"),
      save(tmp.path, "a.txt", "two", "base"),
    ])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
    const content = await Bun.file(path.join(tmp.path, "a.txt")).text()
    expect(["one", "two"]).toContain(content)
    const stale = await save(tmp.path, "a.txt", "stale", "base")
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ message: "File changed on disk. Your edits have not been saved." })
    expect(await Bun.file(path.join(tmp.path, "a.txt")).text()).toBe(content)
  })

  test("rejects absolute, traversal, missing, directory, binary and symlink escape targets", async () => {
    await using tmp = await tmpdir({ git: true })
    await using outside = await tmpdir({ git: true })
    await Bun.write(path.join(outside.path, "outside.txt"), "untouched")
    await Bun.write(path.join(tmp.path, "binary.dat"), new Uint8Array([0, 1, 2]))
    await fs.symlink(outside.path, path.join(tmp.path, "linked"), process.platform === "win32" ? "junction" : "dir")
    for (const name of [
      "../outside.txt",
      "..\\outside.txt",
      path.join(outside.path, "outside.txt"),
      "C:/outside.txt",
      "\\\\server\\share\\file.txt",
      ".",
      "binary.dat",
      "linked/outside.txt",
    ]) {
      expect((await save(tmp.path, name, "overwrite", "untouched")).status).toBe(400)
    }
    expect((await save(tmp.path, "missing.txt", "create", "")).status).toBe(404)
    expect(await Bun.file(path.join(outside.path, "outside.txt")).text()).toBe("untouched")
    expect(await Bun.file(path.join(tmp.path, "missing.txt")).exists()).toBe(false)
  })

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

  test("fresh Web file searches observe additions, renames and removals after the index is warm", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, "warm.txt"), "warm")
    await Effect.runPromise(
      pollWithTimeout(
        Effect.promise(async () => {
          const response = await request(FilePaths.findFile, tmp.path, { query: "warm", type: "file" })
          return (await response.json()).includes("warm.txt") || undefined
        }),
        "file search index was not ready",
      ),
    )
    const search = async (query: string, extra?: Record<string, string>) => {
      const response = await request(FilePaths.findFile, tmp.path, { query, fresh: "true", dirs: "false", ...extra })
      expect(response.status).toBe(200)
      return (await response.json()) as string[]
    }
    await Bun.write(path.join(tmp.path, "nested", "created.txt"), "created")
    expect(await search("nested\\created.txt")).toContain("nested/created.txt")
    expect(await search("nested", { type: "directory" })).toEqual(["nested/"])
    expect(await search("nested", { type: "file" })).toEqual(["nested/created.txt"])
    await fs.rename(path.join(tmp.path, "nested", "created.txt"), path.join(tmp.path, "nested", "renamed.txt"))
    expect(await search("created.txt")).not.toContain("nested/created.txt")
    expect(await search("renamed.txt")).toContain("nested/renamed.txt")
    await fs.unlink(path.join(tmp.path, "nested", "renamed.txt"))
    expect(await search("renamed.txt")).not.toContain("nested/renamed.txt")
  })

  test("fresh Web search preserves hidden/ignore rules, current directory scope and result limits", async () => {
    await using tmp = await tmpdir({ git: true })
    await Bun.write(path.join(tmp.path, ".gitignore"), "ignored.txt\n")
    for (const name of ["match-a.txt", "match-b.txt", "ignored.txt", ".hidden.txt", "nested/match-c.txt"]) {
      await Bun.write(path.join(tmp.path, name), "fixture")
    }
    const all = await request(FilePaths.findFile, tmp.path, { query: "", fresh: "true", dirs: "false", limit: "200" })
    expect(all.status).toBe(200)
    expect(await all.json()).toEqual(expect.arrayContaining(["match-a.txt", "match-b.txt", "nested/match-c.txt"]))
    const hidden = await request(FilePaths.findFile, tmp.path, { query: "hidden", fresh: "true" })
    expect(await hidden.json()).toEqual([])
    const ignored = await request(FilePaths.findFile, tmp.path, { query: "ignored", fresh: "true" })
    expect(await ignored.json()).toEqual([])
    const limited = await request(FilePaths.findFile, tmp.path, {
      query: "match",
      fresh: "true",
      dirs: "false",
      limit: "1",
    })
    expect(await limited.json()).toHaveLength(1)
    const nested = await request(FilePaths.findFile, path.join(tmp.path, "nested"), {
      query: "match",
      fresh: "true",
      dirs: "false",
    })
    expect(await nested.json()).toEqual(["match-c.txt"])
  })
})
