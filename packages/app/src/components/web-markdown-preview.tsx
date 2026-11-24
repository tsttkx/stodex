import { Markdown } from "@stodex-ai/session-ui/markdown"
import type { JSX } from "solid-js"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { previewFileLink, previewImageSource } from "@/utils/web-file-link"

export type MarkdownEditorAttributes = Pick<JSX.HTMLAttributes<HTMLDivElement>,
  "role" | "aria-label" | "aria-multiline" | "class" | "contentEditable" | "onBeforeInput" | "onInput" | "onCompositionEnd" |
  "onPaste" | "onDrop" | "onKeyDown"
>

export default function WebMarkdownPreview(props: { path: string; text: string; editor?: MarkdownEditorAttributes }) {
  const file = useFile()
  const sdk = useSDK()
  const language = useLanguage()
  return (
    <Markdown
      text={props.text.replace(/^\uFEFF/, "")}
      deferRendering
      {...props.editor}
      transformHtml={async (html) => {
        const source = { path: props.path, directory: sdk().directory }
        const template = document.createElement("template")
        template.innerHTML = html
        template.content.querySelectorAll<HTMLAnchorElement>("a[href], a[data-file-href]").forEach((link) => {
          if (props.editor) link.setAttribute("contenteditable", "false")
          const href = link.getAttribute("data-file-href") ?? link.getAttribute("href") ?? ""
          const path = previewFileLink(href, source.path, source.directory)
          if (!path) return
          link.removeAttribute("data-file-href")
          link.setAttribute("href", path.split("/").map(encodeURIComponent).join("/"))
        })
        await Promise.all(
          Array.from(template.content.querySelectorAll<HTMLImageElement>("img[src]")).map(async (image) => {
            const href = image.getAttribute("src") ?? ""
            if (/^(?:https?:|data:)/i.test(href) || href.startsWith("//")) return
            const path = previewFileLink(href, source.path, source.directory)
            image.removeAttribute("src")
            if (path) {
              await file.load(path)
              const content = file.get(path)?.content
              const url = content && previewImageSource(content)
              if (url) {
                image.setAttribute("src", url)
                return
              }
            }
            const notice = document.createElement("span")
            notice.setAttribute("role", "img")
            notice.setAttribute("aria-label", image.alt || href)
            notice.textContent = `${image.alt || href} — ${language.t("web.fileCard.unavailable")}`
            image.replaceWith(notice)
          }),
        )
        return template.innerHTML
      }}
    />
  )
}
