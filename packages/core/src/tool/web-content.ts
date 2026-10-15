export * as WebContent from "./web-content"

import { DomUtils, Parser, parseDocument } from "htmlparser2"
import TurndownService from "turndown"
import { TextDecoder } from "node:util"

export function decode(body: Uint8Array, contentType: string) {
  // A BOM takes precedence over transport and in-document declarations.
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return new TextDecoder().decode(body)
  if (body[0] === 0xff && body[1] === 0xfe) return new TextDecoder("utf-16le").decode(body)
  if (body[0] === 0xfe && body[1] === 0xff) return new TextDecoder("utf-16be").decode(body)
  const charset = (value: string) => value.match(/(?:^|;)\s*charset\s*=\s*["']?([^\s;"']+)/i)?.[1]
  const meta = /(?:text\/html|application\/xhtml\+xml)/i.test(contentType)
    ? DomUtils.getElementsByTagName(
        "meta",
        parseDocument(new TextDecoder().decode(body.subarray(0, 4096))),
        true,
      ).flatMap((node) =>
        node.attribs.charset
          ? [node.attribs.charset]
          : node.attribs["http-equiv"]?.toLowerCase() === "content-type"
            ? [charset(node.attribs.content ?? "")]
            : [],
      )
    : []
  for (const label of [charset(contentType), ...meta, "utf-8"]) {
    if (!label) continue
    // Invalid server labels must not prevent a valid HTML declaration or UTF-8 fallback.
    try {
      return new TextDecoder(label.trim()).decode(body)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }
  return new TextDecoder().decode(body)
}

function cleanHTML(html: string, url?: string) {
  const document = parseDocument(html)
  const elements = DomUtils.getElementsByTagName("*", document, true)
  const titleNode = elements.find((node) => node.name === "title")
  const title = titleNode ? DomUtils.textContent(titleNode).trim() : ""
  const main = elements.filter((node) => node.name === "main" || node.attribs.role === "main")
  const articles = elements.filter((node) => node.name === "article")
  const bodies = elements.filter((node) =>
    `${node.attribs.id ?? ""} ${node.attribs.class ?? ""}`
      .split(/\s+/)
      .some((token) => /^(?:article[-_](?:body|content)|post[-_]content|entry[-_]content|content_txt)$/i.test(token)),
  )
  const candidate =
    main.length === 1 ? main[0] : articles.length === 1 ? articles[0] : bodies.length === 1 ? bodies[0] : undefined
  // Only select an explicit, non-empty content landmark. Indexes and ambiguous pages keep their body.
  const root =
    candidate &&
    (DomUtils.textContent(candidate).trim().length >= 80 ||
      DomUtils.getElementsByTagName("img", candidate, true).length > 0 ||
      DomUtils.getElementsByTagName("table", candidate, true).length > 0)
      ? candidate
      : document
  const chrome =
    /^(?:site[-_])?(?:nav(?:igation)?|navbox(?:_new)?|nav_con|sidebar|footer|header|recommendations?|related[-_](?:posts|articles)|cookie[-_]banner|share[-_]tools|modal)$/i
  const inside = new Set(root === document ? [] : [root, ...DomUtils.getElementsByTagName("*", root, true)])
  const removed = new Set<object>()
  elements.forEach((node) => {
    const tokens = `${node.attribs.id ?? ""} ${node.attribs.class ?? ""}`.split(/\s+/)
    const hidden =
      node.attribs["aria-hidden"] === "true" ||
      "hidden" in node.attribs ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(
        node.attribs.style ?? "",
      )
    if (
      ["script", "style", "noscript", "iframe", "object", "embed", "template", "nav"].includes(node.name) ||
      hidden ||
      node.attribs.role === "dialog" ||
      node.attribs.role === "navigation" ||
      (node.parent && removed.has(node.parent)) ||
      (!inside.has(node) && ["header", "footer", "aside"].includes(node.name)) ||
      tokens.some((token) => chrome.test(token) && (!inside.has(node) || !/^(?:header|footer)$/i.test(token)))
    ) {
      removed.add(node)
      DomUtils.removeElement(node)
      return
    }
    if (!url) return
    for (const attr of ["href", "src"]) {
      const value = node.attribs[attr]
      if (!value || value.startsWith("#")) continue
      const resolved = URL.parse(value, url)
      if (resolved && ["http:", "https:"].includes(resolved.protocol)) node.attribs[attr] = resolved.href
    }
  })
  if (
    (candidate && removed.has(candidate)) ||
    (root !== document &&
      !DomUtils.textContent(root).trim() &&
      DomUtils.getElementsByTagName("img", root, true).length === 0 &&
      DomUtils.getElementsByTagName("table", root, true).length === 0)
  )
    return DomUtils.getOuterHTML(document)
  const body = DomUtils.getOuterHTML(root)
  if (root === document || !title || DomUtils.textContent(root).includes(title)) return body
  const escaped = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  return `<h1>${escaped}</h1>${body}`
}

export function markdown(html: string, url?: string) {
  const turndown = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  })
  turndown.remove(["script", "style", "meta", "link"])
  return turndown.turndown(cleanHTML(html, url))
}

export function text(html: string, url?: string) {
  const output: string[] = []
  const parser = new Parser({ ontext: (value) => output.push(value) })
  parser.end(cleanHTML(html, url))
  return output.join("").trim()
}
