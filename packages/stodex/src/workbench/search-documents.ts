import { Parser } from "htmlparser2"
import { BlobReader, Uint8ArrayReader, ZipReader, type Entry } from "@zip.js/zip.js"
import { availableParallelism } from "node:os"
import path from "node:path"

declare const STODEX_SEARCH_WORKER_PATH: string | undefined

const limit = 32 * 1024 * 1024
const capacity = Math.max(1, Math.min(4, availableParallelism() - 1))
const active = new Set<Promise<void>>()
const idle = new Map<Worker, ReturnType<typeof setTimeout>>()

export type DocumentInput = { extension: string; bytes: Uint8Array }

export async function documentText(file: string, signal?: AbortSignal) {
  const source = Bun.file(file)
  const extension = path.extname(file).toLowerCase()
  // Keep large Office archives seekable and avoid copying large PDFs into a worker.
  if (extension !== ".pdf" && source.size > 2 * 1024 * 1024) return officeText(extension, source, signal)
  const input = { extension, bytes: await source.bytes() }
  signal?.throwIfAborted()
  if (capacity === 1 || input.bytes.length > 8 * 1024 * 1024) return extractDocument(input, signal)
  // Queue bytes, never a path whose authorization could change during the wait.
  while (active.size >= capacity) {
    await Promise.race(active)
    signal?.throwIfAborted()
  }
  const slot = Promise.withResolvers<void>()
  active.add(slot.promise)
  try {
    // Worker startup failure must not turn a valid document into a silent miss.
    return await parseInWorker(input, signal).catch(() => {
      signal?.throwIfAborted()
      return extractDocument(input, signal)
    })
  } finally {
    active.delete(slot.promise)
    slot.resolve()
  }
}

async function parseInWorker(input: DocumentInput, signal?: AbortSignal) {
  const cached = idle.entries().next().value
  const worker = cached?.[0] ?? new Worker(typeof STODEX_SEARCH_WORKER_PATH === "string"
    ? STODEX_SEARCH_WORKER_PATH
    : new URL(import.meta.url.endsWith(".ts") ? "./search-worker.ts" : "./search-worker.js", import.meta.url),
    { type: "module" })
  if (cached) {
    clearTimeout(cached[1])
    idle.delete(worker)
    if ("ref" in worker && typeof worker.ref === "function") worker.ref()
  }
  const response = Promise.withResolvers<string | undefined>()
  const abort = () => response.reject(signal?.reason)
  signal?.addEventListener("abort", abort, { once: true })
  worker.onmessage = (event: MessageEvent<{ text?: string }>) => response.resolve(event.data.text)
  worker.onerror = event => {
    event.preventDefault()
    response.reject(new Error(event.message))
  }
  let reusable = false
  try {
    worker.postMessage(input)
    const text = await response.promise
    reusable = true
    return text
  } finally {
    signal?.removeEventListener("abort", abort)
    worker.onmessage = worker.onerror = null
    if (reusable) {
      const timer = setTimeout(() => {
        idle.delete(worker)
        worker.terminate()
      }, 15_000)
      timer.unref()
      if ("unref" in worker && typeof worker.unref === "function") worker.unref()
      idle.set(worker, timer)
    } else worker.terminate()
  }
}

export function extractDocument(input: DocumentInput, signal?: AbortSignal) {
  return input.extension === ".pdf" ? pdfText(input.bytes, signal) : officeText(input.extension, input.bytes, signal)
}

async function officeText(file: string, source: Blob | Uint8Array, signal?: AbortSignal) {
  const spreadsheet = /\.xlsx$/i.test(file)
  const parts = spreadsheet ? /^xl\/(?:workbook|sharedStrings|worksheets\/sheet\d+)\.xml$/
    : /\.pptx$/i.test(file) ? /^ppt\/(?:slides\/slide|notesSlides\/notesSlide)\d+\.xml$/
    : /^word\/document\.xml$/
  // Office archives contain many small XML parts. Avoid a disk read per ZIP
  // range on ordinary documents, without copying a large embedded media pack.
  const reader = source instanceof Uint8Array
    ? new ZipReader(new Uint8ArrayReader(source), { useWebWorkers: false })
    : new ZipReader(new BlobReader(source))
  try {
    const entries: Entry[] = []
    let count = 0
    let declared = 0
    for await (const entry of reader.getEntriesGenerator()) {
      signal?.throwIfAborted()
      if (++count > 10000) return
      if (entry.directory || !parts.test(entry.filename)) continue
      declared += entry.uncompressedSize
      if (declared > limit || entry.encrypted) return
      entries.push(entry)
    }
    if (!entries.length) return
    // Read shared strings before their references, even when the ZIP stores them last.
    const rank = (name: string) => name === "xl/sharedStrings.xml" ? -2 : name === "xl/workbook.xml" ? -1
      : Number(name.match(/(\d+)\.xml$/)?.[1] ?? 0) * 2 + Number(name.startsWith("ppt/notesSlides/"))
    entries.sort((a, b) => rank(a.filename) - rank(b.filename))
    const strings: string[] = []
    const lines: string[] = []
    let expanded = 0
    let length = 0
    const append = (value: string) => {
      if (!value.trim()) return
      length += value.length + 1
      if (length > limit || lines.length === 500_000) throw new Error("Office text exceeds the search limit")
      lines.push(value)
    }
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (!entry.getData) return
      const shared = entry.filename === "xl/sharedStrings.xml"
      let text = ""
      let type = ""
      let capture = ""
      let phonetic = false
      const local = (name: string) => name.slice(name.indexOf(":") + 1)
      const parser = new Parser({
        onopentag(name, attrs) {
          const tag = local(name)
          if (tag === "rPh") phonetic = true
          if (phonetic) return
          if (tag === "sheet" && attrs.name) append(attrs.name)
          if (tag === "c") type = attrs.t ?? ""
          if (tag === "t" || (spreadsheet && (tag === "v" || tag === "f"))) capture = tag
          if (!spreadsheet && (tag === "tab" || tag === "br")) text += " "
        },
        ontext(value) {
          if (capture && !phonetic) text += value
        },
        onclosetag(name) {
          const tag = local(name)
          if (tag === "rPh") phonetic = false
          if (tag === capture) capture = ""
          // Runs within a Word paragraph, a slide or a rich-text cell are continuous.
          if (shared && tag === "si") {
            if (strings.length === 500_000) throw new Error("Too many spreadsheet strings")
            strings.push(text)
            text = ""
            return
          }
          if (spreadsheet ? tag !== "f" && tag !== "c" : tag !== "p") return
          const cell = spreadsheet && tag === "c"
          append(cell && type === "s" && /^\d+$/.test(text) ? strings[Number(text)] ?? ""
            : cell && type === "b" ? (text === "1" ? "TRUE" : "FALSE") : text)
          text = ""
        },
      }, { xmlMode: true })
      const decoder = new TextDecoder()
      await entry.getData(new WritableStream<Uint8Array>({
        write(chunk) {
          signal?.throwIfAborted()
          expanded += chunk.length
          if (expanded > limit) throw new Error("Office XML exceeds the search limit")
          parser.write(decoder.decode(chunk, { stream: true }))
        },
      }), { signal, checkSignature: true })
      parser.end(decoder.decode())
    }
    return lines.join("\n")
  } finally {
    await reader.close()
  }
}

let engine: Promise<import("@hyzyla/pdfium/inline").PDFiumLibrary> | undefined

async function pdfText(bytes: Uint8Array, signal?: AbortSignal) {
  const { PDFiumLibrary } = await import("@hyzyla/pdfium/inline")
  const library = await (engine ??= PDFiumLibrary.init({ disableBase64Warning: true }).catch(error => {
    engine = undefined
    throw error
  }))
  signal?.throwIfAborted()
  const document = await library.loadDocument(bytes)
  try {
    const pages: string[] = []
    let length = 0
    for (const page of document.pages()) {
      try {
        signal?.throwIfAborted()
        const text = page.getText()
        length += text.length
        if (length > limit) return
        pages.push(text)
      } finally {
        page.close()
      }
      // Let a superseding query cancel long documents between pages.
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    return pages.join("\n")
  } finally {
    document.destroy()
  }
}
