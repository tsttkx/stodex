import os from "node:os"
import path from "node:path"

export function getStodexConfigDirectory(configDirectory?: string) {
  return (
    configDirectory ??
    process.env.STODEX_CONFIG_DIR ??
    process.env.OPENCODE_CONFIG_DIR ??
    path.join(os.homedir(), ".config", "stodex")
  ).normalize("NFC")
}
