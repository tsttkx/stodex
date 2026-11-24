import { expect, test } from "bun:test"
import { exportLibraryPageMarkdown } from "../src/components/workbench/library-page-export"

const image = "wsi_019a01234567_74f435f2-8d93-41d0-91c7-e277f1594cd0"
const tag = `<img data-page-library-image="${image}" alt="A > B" contenteditable="false">`

test("embeds the same library image once per fetch while leaving literal Markdown unchanged", async () => {
  const literal = ["`" + tag + "`", "```html", tag, "```", ""].join("\r\n")
  const markdown = literal + "\r\n" + tag + "\r\n\r\n> " + tag + "\r\n"
  const calls: string[] = []
  const exported = await exportLibraryPageMarkdown(markdown, async (id) => {
    calls.push(id)
    return new Blob([Uint8Array.of(1, 2, 3)], { type: "image/png" })
  })
  const embedded = '<img alt="A > B" src="data:image/png;base64,AQID">'

  expect(calls).toEqual([image])
  expect(exported.missingAssets).toBe(false)
  expect(exported.markdown.replaceAll("&gt;", ">")).toBe(literal + "\r\n" + embedded + "\r\n\r\n> " + embedded + "\r\n")
})

test("keeps unresolved image references in the exported source and reports them", async () => {
  const markdown = "# Notes\n\n" + tag + "\n"
  await expect(exportLibraryPageMarkdown(markdown, async () => undefined)).resolves.toEqual({
    markdown,
    missingAssets: true,
  })
})

test("returns an image-free page verbatim without looking up attachments", async () => {
  const markdown = "# Notes\r\n\r\n![an external image](https://example.com/sample.png)\r\n"
  await expect(exportLibraryPageMarkdown(markdown, async () => { throw new Error("Unexpected attachment lookup") })).resolves.toEqual({
    markdown,
    missingAssets: false,
  })
})

test("embeds available audio and preserves an unresolved video in the same export", async () => {
  const video = "wsi_019a01234567_18ec1bec-fa39-48d7-9d60-42586b04211b"
  const missing = `<video controls data-page-library-media="${video}"></video>`
  const result = await exportLibraryPageMarkdown(
    `<audio controls data-page-library-media="${image}"></audio>\n\n${missing}`,
    async (id) => id === image ? new Blob([Uint8Array.of(1, 2, 3)], { type: "audio/mpeg" }) : undefined,
  )
  expect(result.missingAssets).toBe(true)
  expect(result.markdown).toContain('src="data:audio/mpeg;base64,AQID"')
  expect(result.markdown).toEndWith(missing)
})
