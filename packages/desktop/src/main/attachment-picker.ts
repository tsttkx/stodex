import { randomUUID } from "node:crypto"
import { open } from "node:fs/promises"

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MEDIA_BYTES = 128 * 1024 * 1024
const media = (path: string) => /\.(mp4|webm|mp3|wav|ogg|m4a)$/i.test(path)

export function createPickedFileAuthorizations(
  read: (path: string, maxBytes: number) => Promise<ArrayBuffer> = readAttachment,
  budget?: number,
) {
  const selections = new Map<string, { sender: number; paths: Set<string>; remaining: number; ordinary: number; pending: Promise<void> }>()

  return {
    add(sender: number, paths: string[]) {
      const token = randomUUID()
      selections.set(token, {
        sender, paths: new Set(paths), remaining: budget ?? MEDIA_BYTES,
        ordinary: budget ?? MAX_ATTACHMENT_BYTES, pending: Promise.resolve(),
      })
      return token
    },
    async read(sender: number, token: string, path: string) {
      const selection = selections.get(token)
      if (selection?.sender !== sender || !selection.paths.delete(path))
        throw new Error("File was not selected by the picker")
      // Reads in one selection must settle before the next receives its remaining budget.
      const result = selection.pending.then(async () => {
        const bytes = await read(path, media(path) ? selection.remaining : Math.min(selection.remaining, selection.ordinary))
        if (!media(path)) selection.ordinary -= bytes.byteLength
        selection.remaining -= bytes.byteLength
        return bytes
      })
      selection.pending = result.then(() => undefined, () => undefined)
      return result.finally(() => {
        if (selection.paths.size === 0) selections.delete(token)
      })
    },
    release(sender: number, token: string) {
      if (selections.get(token)?.sender === sender) selections.delete(token)
    },
  }
}

export function assertAttachmentBudget(files: { size: number; name?: string }[]) {
  const ordinary = files.reduce((sum, file) => sum + (media(file.name ?? "") ? 0 : file.size), 0)
  if (ordinary > MAX_ATTACHMENT_BYTES) throw new Error("Selected attachments exceed the 20 MB limit")
  const total = files.reduce((sum, file) => sum + file.size, 0)
  if (total > MEDIA_BYTES) throw new Error("Selected attachments exceed the 128 MB limit")
}

export async function readAttachment(filePath: string, maxBytes = MAX_ATTACHMENT_BYTES) {
  const file = await open(filePath, "r")
  try {
    const info = await file.stat()
    if (info.size > maxBytes)
      throw new Error(`Selected attachments exceed the ${maxBytes / 1024 / 1024} MB limit`)
    const bytes = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const result = await file.read(bytes, offset, info.size - offset, offset)
      if (result.bytesRead === 0) break
      offset += result.bytesRead
    }
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + offset) as ArrayBuffer
  } finally {
    await file.close()
  }
}
