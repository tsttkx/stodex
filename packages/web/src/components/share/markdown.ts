import DOMPurify from "dompurify"
import { marked } from "marked"
import { bundledLanguages, codeToHtml } from "shiki"
import markedShiki from "marked-shiki"

// Match the application's Markdown sanitizer policy while retaining Shiki styles.
const config = {
  USE_PROFILES: { html: true, mathMl: true },
  SANITIZE_NAMED_PROPS: true,
  FORBID_TAGS: ["style"],
  FORBID_CONTENTS: ["style", "script"],
  ADD_TAGS: ["svg", "path"],
  ADD_ATTR: ["d", "viewBox", "preserveAspectRatio", "xmlns", "target"],
}

if (typeof window !== "undefined" && DOMPurify.isSupported) {
  DOMPurify.addHook("afterSanitizeAttributes", (node: Element) => {
    if (!(node instanceof HTMLAnchorElement) || node.target !== "_blank") return
    const rel = new Set((node.getAttribute("rel") ?? "").split(/\s+/).filter(Boolean))
    rel.add("noopener")
    rel.add("noreferrer")
    node.setAttribute("rel", Array.from(rel).join(" "))
  })
}

const parser = marked.use(
  {
    renderer: {
      link({ href, title, text }) {
        const titleAttr = title ? ` title="${title}"` : ""
        return `<a href="${href}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`
      },
    },
  },
  markedShiki({
    highlight(code, lang) {
      return codeToHtml(code, {
        lang: lang && Object.hasOwn(bundledLanguages, lang) ? lang : "text",
        themes: { light: "github-light", dark: "github-dark" },
      })
    },
  }),
)

export async function renderMarkdown(markdown: string) {
  if (!DOMPurify.isSupported) return ""
  return DOMPurify.sanitize(await parser.parse(markdown), config)
}
