import { extractDocument, type DocumentInput } from "./search-documents"

self.onmessage = async (event: MessageEvent<DocumentInput>) => {
  // An invalid archive is a document miss, not a reason to parse it a second time.
  const text = await extractDocument(event.data).catch(() => undefined)
  self.postMessage({ text })
}
