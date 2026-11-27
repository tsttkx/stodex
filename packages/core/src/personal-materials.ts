import path from "node:path"
import { readFileSync } from "node:fs"

/** Shared by the desktop migrator and every service that opens personal materials. */
export const materialsPointer = "personal-materials.json"

export function personalMaterialsRoot(data: string) {
  let value: string
  try {
    value = readFileSync(path.join(data, materialsPointer), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return data
    throw error
  }
  const record: unknown = JSON.parse(value)
  if (!record || typeof record !== "object" || !("directory" in record) || typeof record.directory !== "string" ||
    !path.isAbsolute(record.directory) || !("id" in record) || typeof record.id !== "string")
    throw new Error("Invalid personal materials location")
  // Refuse to initialize an empty library if a removable disk is missing or replaced.
  if (readFileSync(path.join(record.directory, ".stodex-materials"), "utf8") !== record.id)
    throw new Error("The personal materials drive does not match the configured location")
  return record.directory
}
