import { mkdir, open } from "node:fs/promises"
import { join } from "node:path"
import type { PastedContent } from "./types"
import { getStodexConfigDirectory } from "../stodex-paths"

const IMAGE_STORE_DIR = "image-cache"
const MAX_STORED_IMAGE_PATHS = 200
const storedImagePaths = new Map<number, string>()

function getImagePath(content: PastedContent, sessionID: string) {
  return join(
    getStodexConfigDirectory(),
    IMAGE_STORE_DIR,
    sessionID,
    `${content.id}.${content.mediaType?.split("/")[1] || "png"}`,
  )
}

export function cacheImagePath(content: PastedContent, sessionID: string) {
  if (content.type !== "image") return null
  const imagePath = getImagePath(content, sessionID)
  evictOldestIfAtCap()
  storedImagePaths.set(content.id, imagePath)
  return imagePath
}

export async function storeImage(content: PastedContent, sessionID: string) {
  if (content.type !== "image") return null
  try {
    const imagePath = getImagePath(content, sessionID)
    await mkdir(join(getStodexConfigDirectory(), IMAGE_STORE_DIR, sessionID), { recursive: true })
    const file = await open(imagePath, "w", 0o600)
    try {
      await file.writeFile(content.content, { encoding: "base64" })
      await file.datasync()
    } finally {
      await file.close()
    }
    evictOldestIfAtCap()
    storedImagePaths.set(content.id, imagePath)
    return imagePath
  } catch {
    return null
  }
}

export function getStoredImagePath(imageID: number) {
  return storedImagePaths.get(imageID) ?? null
}

function evictOldestIfAtCap() {
  while (storedImagePaths.size >= MAX_STORED_IMAGE_PATHS) {
    const oldest = storedImagePaths.keys().next().value
    if (oldest === undefined) return
    storedImagePaths.delete(oldest)
  }
}
