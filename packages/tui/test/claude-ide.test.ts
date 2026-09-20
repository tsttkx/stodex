import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, parse } from "node:path"
import {
  cleanupStaleIdeLockfiles,
  detectIDEs,
  formatWorkspaceFolders,
  getSortedIdeLockfiles,
  ideMcpConfig,
  readIdeLockfile,
} from "../src-ink/claude-ide"

test("IDE workspace matching includes root folders and respects directory boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-ide-workspace-"))
  try {
    await mkdir(join(root, "ide"))
    const file = join(root, "ide", "41001.lock")
    for (const folder of [parse(root).root, root, join(root, "workspace")]) {
      await writeFile(file, JSON.stringify({ workspaceFolders: [folder] }))
      const cwd = join(root, "workspace", "nested")
      expect(await detectIDEs(false, { configHome: root, cwd, envPort: null, terminal: null })).toHaveLength(1)
    }
    await writeFile(file, JSON.stringify({ workspaceFolders: [join(root, "workspace")] }))
    expect(await detectIDEs(false, { configHome: root, cwd: join(root, "workspace-other"), envPort: null, terminal: null })).toHaveLength(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "win32")("IDE discovery matches Windows path casing and separators", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-ide-case-"))
  try {
    await mkdir(join(root, "ide"))
    await writeFile(join(root, "ide", "41001.lock"), JSON.stringify({ workspaceFolders: [join(root, "WorkSpace")] }))
    const cwd = join(root, "workspace", "nested").toLowerCase().replaceAll("\\", "/")
    expect(await detectIDEs(false, { configHome: root, cwd, envPort: null, terminal: null })).toHaveLength(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a malformed IDE lockfile does not hide valid workspace IDEs", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-ide-invalid-"))
  try {
    await mkdir(join(root, "ide"), { recursive: true })
    await writeFile(join(root, "ide", "41001.lock"), JSON.stringify({ workspaceFolders: [root], pid: process.pid }))
    for (const workspaceFolders of ["invalid", [123], {}, null]) {
      await writeFile(join(root, "ide", "41002.lock"), JSON.stringify({ workspaceFolders }))
      expect((await detectIDEs(false, { configHome: root, cwd: root, envPort: null, terminal: null })).map((ide) => ide.port)).toEqual([41001])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each(["bad.lock", "123extra.lock", "0.lock", "65536.lock"])("IDE discovery rejects an invalid port filename %s", async (filename) => {
  const root = await mkdtemp(join(tmpdir(), "stodex-ide-port-"))
  try {
    const file = join(root, filename)
    await writeFile(file, JSON.stringify({ workspaceFolders: [root] }))
    expect(await readIdeLockfile(file)).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Claude IDE lockfiles retain source sorting, legacy parsing, workspace matching, transports, and auth", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-claude-ide-"))
  try {
    const directory = join(root, "workspace")
    await mkdir(join(root, "ide"), { recursive: true })
    await mkdir(join(directory, "nested"), { recursive: true })
    const websocket = join(root, "ide", "41001.lock")
    const sse = join(root, "ide", "41002.lock")
    const legacy = join(root, "ide", "41003.lock")
    await writeFile(websocket, JSON.stringify({
      workspaceFolders: [directory],
      pid: process.pid,
      ideName: "Cursor",
      transport: "ws",
      authToken: "LOCK_AUTH_TOKEN",
    }))
    await writeFile(sse, JSON.stringify({
      workspaceFolders: [join(root, "other")],
      pid: process.pid,
      ideName: "VS Code",
      transport: "sse",
    }))
    await writeFile(legacy, `${directory}\n${join(root, "second")}`)
    const now = Date.now() / 1000
    await utimes(websocket, now - 3, now - 3)
    await utimes(sse, now - 2, now - 2)
    await utimes(legacy, now - 1, now - 1)

    expect(await getSortedIdeLockfiles(root)).toEqual([legacy, sse, websocket])
    expect(await readIdeLockfile(legacy)).toMatchObject({
      port: 41003,
      workspaceFolders: [directory, join(root, "second")],
      useWebSocket: false,
    })

    const detected = await detectIDEs(true, {
      configHome: root,
      cwd: join(directory, "nested"),
      envPort: null,
      terminal: null,
    })
    expect(detected).toHaveLength(3)
    expect(detected.find((ide) => ide.port === 41001)).toMatchObject({
      name: "Cursor",
      url: "ws://127.0.0.1:41001",
      isValid: true,
      authToken: "LOCK_AUTH_TOKEN",
    })
    expect(detected.find((ide) => ide.port === 41002)).toMatchObject({
      name: "VS Code",
      url: "http://127.0.0.1:41002/sse",
      isValid: false,
    })
    expect((await detectIDEs(false, {
      configHome: root,
      cwd: join(directory, "nested"),
      envPort: null,
      terminal: null,
    })).map((ide) => ide.port)).toEqual([41003, 41001])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Claude IDE stale cleanup removes dead processes and retains live process lockfiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-claude-ide-cleanup-"))
  try {
    await mkdir(join(root, "ide"), { recursive: true })
    const stale = join(root, "ide", "42001.lock")
    const live = join(root, "ide", "42002.lock")
    await writeFile(stale, JSON.stringify({ workspaceFolders: [root], pid: 2_147_483_647 }))
    await writeFile(live, JSON.stringify({ workspaceFolders: [root], pid: process.pid }))

    await cleanupStaleIdeLockfiles(root)

    expect(await stat(stale).then(() => true, () => false)).toBe(false)
    expect(JSON.parse(await readFile(live, "utf8"))).toMatchObject({ pid: process.pid })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Claude IDE workspace labels strip cwd, show two entries, and preserve the source ellipsis budget", () => {
  const cwd = join("D:\\", "project")
  expect(formatWorkspaceFolders([
    join(cwd, "packages", "first"),
    join(cwd, "packages", "second"),
    join(cwd, "packages", "third"),
  ], cwd, 40)).toBe("packages\\first, packages\\second, …")
})

test("Claude IDE MCP adaptation keeps SSE unauthenticated and applies the source WebSocket authorization header", () => {
  const base = { name: "IDE", port: 43001, workspaceFolders: [], isValid: true }
  expect(ideMcpConfig({ ...base, url: "http://127.0.0.1:43001/sse", authToken: "ignored-for-sse" })).toEqual({
    type: "remote",
    transport: "sse",
    url: "http://127.0.0.1:43001/sse",
    oauth: false,
  })
  expect(ideMcpConfig({ ...base, url: "ws://127.0.0.1:43001", authToken: "ws-auth" })).toEqual({
    type: "websocket",
    url: "ws://127.0.0.1:43001",
    headers: { "X-Claude-Code-Ide-Authorization": "ws-auth" },
  })
})
