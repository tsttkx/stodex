import { previewFileLink } from "./web-file-link"

// Resolve static assets through the existing workspace file boundary. The sandbox
// receives content URLs, never the application's authorization or filesystem URLs.
export async function prepareHtmlPreview(
  html: string,
  path: string,
  directory: string,
  read: (path: string) => Promise<{ content: string; encoding?: "base64"; mimeType?: string }>,
) {
  const document = new DOMParser().parseFromString(html, "text/html")
  document.querySelectorAll("base").forEach((base) => base.remove())
  const external = (href: string) => /^(?:https?:|data:|blob:|#|\/\/)/i.test(href)
  const assets = new Map<string, Promise<string>>()
  const asset = (href: string, source: string, mime: string, parents = new Set<string>()): Promise<string> => {
    if (!href || external(href)) return Promise.resolve(href)
    const local = previewFileLink(href, source, directory)
    if (!local) return Promise.reject(new Error(`Cannot preview asset: ${href}`))
    const key = `${mime}:${local}`
    if (parents.has(key)) return Promise.reject(new Error(`Circular preview asset: ${local}`))
    // CSS imports carry their own ancestry. Sharing an in-flight CSS promise
    // between parallel roots could turn a circular import into a deadlock.
    const cached = mime !== "text/css" && assets.get(key)
    if (cached) return cached
    const pending = read(local).then(async (content) => {
      const type = content.mimeType ?? mime
      if (content.encoding === "base64") return `data:${type};base64,${content.content}`
      const text = type === "text/css" ? await css(content.content, local, new Set([...parents, key])) : content.content
      return `data:${type};charset=utf-8,${encodeURIComponent(text)}`
    })
    if (mime !== "text/css") assets.set(key, pending)
    return pending
  }
  const css = async (text: string, source: string, parents = new Set<string>()): Promise<string> => {
    const urls = [...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)'";]+))\s*\)/gi)]
    const rewritten = await Promise.all(
      urls.map(async (match) => {
        const href = match[1] ?? match[2] ?? match[3] ?? ""
        if (external(href)) return match[0]
        const extension = href.split(/[?#]/)[0]?.split(".").at(-1)?.toLowerCase()
        const mime =
          extension === "svg" ? "image/svg+xml" : extension === "css" ? "text/css" : "application/octet-stream"
        return `url("${await asset(href, source, mime, parents)}")`
      }),
    )
    return urls.reduceRight(
      (value, match, index) =>
        value.slice(0, match.index) + rewritten[index] + value.slice(match.index! + match[0].length),
      text,
    )
  }
  await Promise.all([
    ...Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]")).map(async (script) => {
      script.src = await asset(script.getAttribute("src")!, path, "text/javascript")
    }),
    ...Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')).map(async (link) => {
      link.href = await asset(link.getAttribute("href")!, path, "text/css")
    }),
    ...Array.from(document.querySelectorAll<HTMLImageElement>("img[src]")).map(async (image) => {
      image.src = await asset(
        image.getAttribute("src")!,
        path,
        image.getAttribute("src")?.split(".").at(-1) === "svg" ? "image/svg+xml" : "application/octet-stream",
      )
    }),
    ...Array.from(document.querySelectorAll<HTMLStyleElement>("style")).map(async (style) => {
      style.textContent = await css(style.textContent ?? "", path)
    }),
    ...Array.from(document.querySelectorAll<HTMLElement>("[style]")).map(async (element) => {
      element.setAttribute("style", await css(element.getAttribute("style")!, path))
    }),
  ])
  return `<!doctype html>\n${document.documentElement.outerHTML}`
}
