import { previewFileLink } from "./web-file-link"

const standaloneMarker = 'meta[name="stodex-visualization" i]'
const standaloneRuntime = "script[data-stodex-visualization-runtime]"
const standalonePolicy = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' data: blob:",
  "img-src data: blob:",
  "font-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ")

// The preview host separately sandboxes the frame without forms, pop-ups,
// or top-level navigation. Block outbound link navigation inside the document too.
const standaloneNavigation = `
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element && event.target.closest("a, area");
  const href = link && (link.getAttribute("href") || link.getAttribute("xlink:href"));
  if (href && !href.trimStart().startsWith("#")) event.preventDefault();
}, true);
window.navigation?.addEventListener("navigate", (event) => {
  if (event.cancelable && !event.hashChange) event.preventDefault();
});`

export function prepareStandaloneVisualization(document: Document) {
  document.querySelectorAll(`base, meta[charset], meta[http-equiv], ${standaloneMarker}, ${standaloneRuntime}, script[src]`)
    .forEach((element) => element.remove())
  document.querySelectorAll("link[rel]").forEach((link) => {
    const relations = link.getAttribute("rel")?.toLowerCase().split(/\s+/) ?? []
    if (relations.some((rel) => ["dns-prefetch", "preconnect", "prefetch", "prerender", "modulepreload", "preload"].includes(rel))) link.remove()
  })
  document.querySelectorAll("a, area").forEach((link) => {
    const href = link.getAttribute("href") ?? link.getAttribute("xlink:href")
    if (href && !href.trimStart().startsWith("#")) {
      link.removeAttribute("href")
      link.removeAttribute("xlink:href")
    }
    link.removeAttribute("target")
    link.removeAttribute("ping")
  })
  const charset = document.createElement("meta")
  charset.setAttribute("charset", "utf-8")
  const policy = document.createElement("meta")
  policy.httpEquiv = "Content-Security-Policy"
  policy.content = standalonePolicy
  const marker = document.createElement("meta")
  marker.name = "stodex-visualization"
  marker.content = "offline"
  const runtime = document.createElement("script")
  runtime.setAttribute("data-stodex-visualization-runtime", "")
  runtime.textContent = standaloneNavigation
  if (!document.head.querySelector('meta[name="viewport" i]')) {
    const viewport = document.createElement("meta")
    viewport.name = "viewport"
    viewport.content = "width=device-width, initial-scale=1"
    document.head.prepend(viewport)
  }
  document.head.prepend(charset, policy, marker, runtime)
  return `<!doctype html>\n${document.documentElement.outerHTML}`
}

// Resolve static assets through the existing workspace file boundary. The sandbox
// receives content URLs, never the application's authorization or filesystem URLs.
export async function prepareHtmlPreview(
  html: string,
  path: string,
  directory: string,
  read: (path: string) => Promise<{ content: string; encoding?: "base64"; mimeType?: string }>,
) {
  const document = new DOMParser().parseFromString(html, "text/html")
  if (document.querySelector(`${standaloneMarker}[content="offline"]`)) return prepareStandaloneVisualization(document)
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
