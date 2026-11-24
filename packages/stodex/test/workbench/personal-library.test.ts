import { expect, test } from "bun:test"
import path from "node:path"
import { lstat, symlink, unlink } from "node:fs/promises"
import { initializePersonalLibrary } from "../../src/workbench/personal-library"
import {
  libraryHistory,
  listWorkbench,
  mutateLibrary,
  readWorkbench,
  saveWorkbench,
  uploadLibraryFile,
} from "../../src/workbench/store"
import { tmpdir } from "../fixture/fixture"

test("personal library imports project hierarchies and revisions once while preserving original files", async () => {
  await using data = await tmpdir()
  await using project = await tmpdir()
  await using other = await tmpdir()
  const directory = await initializePersonalLibrary(data.path)
  expect(directory).toBe(path.join(data.path, "library"))
  expect(await listWorkbench(directory)).toEqual({ items: [] })

  const space = await saveWorkbench(project.path, { title: "资料", description: "", data: { kind: "space" } })
  const folder = await saveWorkbench(project.path, {
    title: "题库",
    description: "",
    parentID: space.id,
    data: { kind: "folder" },
  })
  const old = await saveWorkbench(project.path, {
    title: "评分说明",
    description: "",
    parentID: folder.id,
    sourceSessionID: "ses_example",
    data: { kind: "page", content: "第一版" },
  })
  const latest = await saveWorkbench(project.path, {
    ...old,
    expectedRevision: old.revision,
    data: { kind: "page", content: "第二版" },
  })
  const experience = await saveWorkbench(project.path, {
    title: "经验",
    description: "",
    data: { kind: "experience", status: "draft", when: "", steps: [], exceptions: "", source: "" },
  })
  const workflow = await saveWorkbench(project.path, {
    title: "画布",
    description: "",
    data: { kind: "workflow", name: "test", nodes: [], edges: [] },
  })
  await mutateLibrary(project.path, { id: folder.id, action: "trash", expectedRevision: folder.revision })

  await Promise.all([
    initializePersonalLibrary(data.path, project.path),
    initializePersonalLibrary(data.path, project.path),
  ])
  expect((await listWorkbench(directory)).items.map((item) => item.id)).toEqual([space.id])
  const trashed = (await listWorkbench(directory, undefined, undefined, true)).items
  expect(trashed.map((item) => item.id)).toEqual([folder.id])
  await expect(readWorkbench(directory, latest.id)).rejects.toThrow("trash")
  await expect(readWorkbench(directory, experience.id)).rejects.toThrow()
  await expect(readWorkbench(directory, workflow.id)).rejects.toThrow()
  await mutateLibrary(directory, { id: folder.id, action: "restore", expectedRevision: trashed[0]!.revision })
  expect(await libraryHistory(directory, latest.id)).toEqual([latest, old])
  const personal = await saveWorkbench(directory, {
    ...latest,
    expectedRevision: latest.revision,
    data: { kind: "page", content: "个人资料更新" },
  })
  await initializePersonalLibrary(data.path, project.path)
  expect(await readWorkbench(directory, personal.id)).toEqual(personal)
  expect(await initializePersonalLibrary(data.path, other.path)).toBe(directory)
  expect(await readWorkbench(directory, personal.id)).toEqual(personal)
  const originalTrash = (await listWorkbench(project.path, undefined, undefined, true)).items
  expect(originalTrash).toEqual(trashed)
})

test("personal library imports binary versions, uses the snapshot for missing source bytes and retains missing-version metadata", async () => {
  await using data = await tmpdir()
  await using project = await tmpdir()
  const first = Buffer.from([0, 13, 129, 255])
  const second = Buffer.from([2, 12, 128, 254])
  const third = Buffer.from([3, 66, 17, 253])
  const initial = await uploadLibraryFile(project.path, { filename: "资料.bin", base64: first.toString("base64") })
  const next = await uploadLibraryFile(project.path, {
    id: initial.id,
    expectedRevision: initial.revision,
    filename: "资料.bin",
    base64: second.toString("base64"),
  })
  const latest = await uploadLibraryFile(project.path, {
    id: next.id,
    expectedRevision: next.revision,
    filename: "资料.bin",
    base64: third.toString("base64"),
  })
  if (latest.data.kind !== "file") throw new Error("Expected a file")
  await unlink(path.join(project.path, latest.data.path))
  await unlink(path.join(project.path, next.versionPath!))
  const directory = await initializePersonalLibrary(data.path, project.path)
  const revisions = await libraryHistory(directory, initial.id)
  expect(revisions.map((item) => item.revision)).toEqual([latest.revision, next.revision, initial.revision])
  const imported = revisions[0]!
  if (imported.data.kind !== "file") throw new Error("Expected an imported file")
  expect(imported.data.path).not.toBe(imported.versionPath)
  expect(path.basename(imported.data.path)).toBe("资料.bin")
  expect(Buffer.from(await Bun.file(path.join(directory, imported.data.path)).arrayBuffer())).toEqual(third)
  expect(Buffer.from(await Bun.file(path.join(directory, imported.versionPath!)).arrayBuffer())).toEqual(third)
  expect(revisions[1]).not.toHaveProperty("versionPath")
  const restored = await mutateLibrary(directory, {
    id: imported.id,
    action: "restore-version",
    revision: initial.revision,
    expectedRevision: latest.revision,
  })
  if (restored.data.kind !== "file") throw new Error("Expected a restored file")
  expect(Buffer.from(await Bun.file(path.join(directory, restored.data.path)).arrayBuffer())).toEqual(first)
  expect(await readWorkbench(project.path, latest.id)).toEqual(latest)
  await expect(lstat(path.join(project.path, latest.data.path))).rejects.toHaveProperty("code", "ENOENT")
})

test("personal library root rejects an existing symbolic link or junction", async () => {
  await using data = await tmpdir()
  await using outside = await tmpdir()
  await symlink(outside.path, path.join(data.path, "library"), process.platform === "win32" ? "junction" : "dir")
  await expect(initializePersonalLibrary(data.path)).rejects.toThrow("symbolic link or junction")
})

test("space comments are optional, bounded and retained in saved versions", async () => {
  await using data = await tmpdir()
  const directory = await initializePersonalLibrary(data.path)
  const first = await saveWorkbench(directory, { title: "独立空间", description: "", data: { kind: "space" } })
  expect(first.data).toEqual({ kind: "space" })
  const second = await saveWorkbench(directory, {
    ...first,
    expectedRevision: first.revision,
    data: { kind: "space", comment: "评分规则等待复核" },
  })
  expect((await readWorkbench(directory, second.id)).data).toEqual(second.data)
  expect(await libraryHistory(directory, second.id)).toEqual([second, first])
  await expect(saveWorkbench(directory, {
    ...second,
    expectedRevision: second.revision,
    data: { kind: "space", comment: "中".repeat(2_001) },
  })).rejects.toThrow()
  expect(await readWorkbench(directory, second.id)).toEqual(second)
})
