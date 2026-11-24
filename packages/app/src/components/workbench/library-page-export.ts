import { renderEditableMarkdown } from "@stodex-ai/ui/context/marked"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { readLibraryUploadBytes } from "./personal-library"

const assetTag = /<img(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>|<(video|audio)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi
const isItemID = Schema.is(Workbench.ID)

export async function exportLibraryPageMarkdown(
  markdown: string,
  loadAsset: (id: string) => Promise<Blob | undefined>,
) {
  if (!/data-page-library-(?:image|media)/.test(markdown)) return { markdown, missingAssets: false }

  // Mark individual occurrences before parsing so identical tags inside code stay untouched.
  const marker = `data-export-${crypto.randomUUID()}`
  const tagged = markdown.replace(assetTag, (tag, _media, offset: number) =>
    tag.replace(/^<(img|video|audio)/i, (_, name) => `<${name} ${marker}="${offset}"`))
  const rendered = document.createElement("template")
  rendered.innerHTML = renderEditableMarkdown(tagged)
  const assets = rendered.content.querySelectorAll<HTMLElement>(
    `img[${marker}][data-page-library-image], :is(video,audio)[${marker}][data-page-library-media]`,
  )
  const dataURLs = new Map<string, string | undefined>()
  const replacements = new Map<number, string>()
  let missingAssets = false

  for (const asset of assets) {
    const id = asset.dataset.pageLibraryImage ?? asset.dataset.pageLibraryMedia
    if (!isItemID(id)) continue
    if (!dataURLs.has(id)) {
      const url = await loadAsset(id).then(async (blob) => {
        if (!blob || !/^(image|audio|video)\//.test(blob.type)) return
        return `data:${blob.type};base64,${await readLibraryUploadBytes(blob)}`
      }).catch(() => undefined)
      dataURLs.set(id, url)
    }
    const src = dataURLs.get(id)
    if (!src) {
      missingAssets = true
      continue
    }
    const offset = Number(asset.getAttribute(marker))
    asset.removeAttribute(marker)
    asset.removeAttribute("contenteditable")
    asset.removeAttribute("data-page-library-image")
    asset.removeAttribute("data-page-library-media")
    asset.removeAttribute("srcset")
    asset.setAttribute("src", src)
    replacements.set(offset, asset.outerHTML)
  }

  return {
    markdown: markdown.replace(assetTag, (tag, _media, offset: number) => replacements.get(offset) ?? tag),
    missingAssets,
  }
}
