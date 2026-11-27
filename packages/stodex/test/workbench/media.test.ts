import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { importWorkflowMedia, playWorkflowMedia, previewWorkflowMedia } from "../../src/workbench/media"

test("project media previews support range playback and stay scoped to a validated artifact", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "stodex-workflow-media-"))
  const data = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex")
  try {
    const artifact = await importWorkflowMedia(root, "分镜.mp4", new Blob([data]).stream(), data.length)
    expect(artifact).toMatchObject({ name: "分镜.mp4", kind: "video", mime: "video/mp4", bytes: data.length })
    const token = new URL((await previewWorkflowMedia(root, artifact.path)).url, "http://localhost").searchParams.get("ticket")!
    const clip = await playWorkflowMedia(token, "bytes=4-7")
    expect(clip.status).toBe(206)
    expect(clip.headers.get("Content-Range")).toBe("bytes 4-7/" + data.length)
    expect(await clip.text()).toBe("ftyp")
    expect((await playWorkflowMedia(token, "bytes=999-")).status).toBe(416)
    const download = await playWorkflowMedia(token, "bytes=-4", true)
    expect(download.headers.get("content-disposition")).toContain("attachment")
    expect(await download.text()).toBe("iso2")
    await expect(previewWorkflowMedia(root, "../outside.mp4")).rejects.toThrow()
    expect((await playWorkflowMedia("unknown")).status).toBe(404)
    await expect(importWorkflowMedia(root, "renamed.png", new Blob([data]).stream(), data.length)).rejects.toThrow("contents")
    await writeFile(path.join(root, artifact.path), Buffer.from("new"))
    expect((await playWorkflowMedia(token)).status).toBe(404)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
