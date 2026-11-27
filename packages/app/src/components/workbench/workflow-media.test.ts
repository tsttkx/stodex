import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { modelTask, runtimeModelTask } from "@/utils/model-task"
import { acceptsMedia, isWorkflowMedia, requestWorkflowMedia, resultMedia, workflowPreviewURL } from "./workflow-media"

const picture = { kind: "image", name: "封面.png", path: ".stodex/workflow-media/cover.png", mime: "image/png" } as const
const clip = { kind: "video", name: "镜头.mp4", path: ".stodex/workflow-media/clip.mp4", mime: "video/mp4" } as const

test("generation model role follows Model settings and uses output capabilities for old configurations", () => {
  expect(modelTask({ compat: { stodexTask: "image" } })).toBe("image")
  expect(modelTask({ modalities: { input: ["text"], output: ["video"] } })).toBe("video")
  expect(modelTask({ modalities: { input: ["image"], output: ["image"] } })).toBe("image")
  expect(modelTask({ modalities: { input: ["image", "video"], output: ["text"] } })).toBe("chat")
  expect(modelTask({ compat: { stodexTask: "chat" }, modalities: { input: ["image"], output: ["image"] } })).toBe("chat")
  const capabilities = { tools: false, input: ["text", "image"], output: ["video"] }
  expect(runtimeModelTask({ capabilities })).toBe("video")
  expect(runtimeModelTask({ capabilities, compat: { stodexTask: "chat" } })).toBe("chat")
  expect(runtimeModelTask({ capabilities: { ...capabilities, output: ["image"] } })).toBe("image")
})

test("only project media references become previews, including nested outputs and repeated references", () => {
  expect([...resultMedia({ result: [picture, { film: clip, still: picture }], note: "Ready" }).values()]).toEqual([picture, clip])
  expect([...resultMedia(JSON.stringify({ frame: picture, movie: clip })).values()]).toEqual([picture, clip])
  expect(resultMedia('{"kind":"image","path":').size).toBe(0)
  expect(isWorkflowMedia({ ...clip, path: "../secrets.mp4" })).toBe(false)
  expect(isWorkflowMedia({ ...clip, path: "D:\\another-project\\clip.mp4" })).toBe(false)
  expect(isWorkflowMedia({ ...clip, mime: "text/html" })).toBe(false)
  expect(acceptsMedia("image", new File(["x"], "cover.JPG"))).toBe(true)
  expect(acceptsMedia("video", new File(["x"], "cover.png", { type: "image/png" }))).toBe(false)
})

test("file upload and preview ticket keep the project, authentication and proxy prefix", async () => {
  const server = createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*")
    if (req.method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "POST")
      res.setHeader("access-control-allow-headers", "authorization,content-type,x-stodex-directory")
      res.writeHead(204).end()
      return
    }
    if (req.method !== "POST" || req.headers.authorization !== "Basic " + btoa("stodex:test") ||
      req.headers["x-stodex-directory"] !== encodeURIComponent("D:\\课程")) {
      res.writeHead(403).end()
      return
    }
    const url = new URL(req.url!, "http://localhost")
    if (url.pathname === "/proxy/web/workbench/media/preview" && url.searchParams.get("path") === clip.path && url.searchParams.get("name") === clip.name) {
      res.end(JSON.stringify({ url: "/web/workbench/media/play?ticket=local-test" }))
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    if (url.pathname === "/proxy/web/workbench/media" && url.searchParams.get("name") === clip.name &&
      req.headers["content-type"] === "application/octet-stream" && Buffer.concat(chunks).toString() === "example bytes") {
      res.end(JSON.stringify(clip))
      return
    }
    res.writeHead(400).end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing HTTP port")
    const endpoint = { url: `http://127.0.0.1:${address.port}/proxy`, password: "test" }
    const signal = new AbortController().signal
    const upload = await requestWorkflowMedia(endpoint, "D:\\课程", new File(["example bytes"], clip.name, { type: clip.mime }), signal)
    expect(upload).toEqual(clip)
    const response = await requestWorkflowMedia(endpoint, "D:\\课程", clip, signal)
    expect(workflowPreviewURL(endpoint.url, response)).toBe(endpoint.url + "/web/workbench/media/play?ticket=local-test")
    expect(workflowPreviewURL(endpoint.url, { url: "https://example.org/web/workbench/media/play?ticket=x" })).toBeUndefined()
    expect(workflowPreviewURL(endpoint.url, { url: "/other/service?ticket=x" })).toBeUndefined()
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
