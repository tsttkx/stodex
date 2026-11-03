import os from "node:os"
import path from "node:path"

export function getStodexConfigDirectory(configDirectory?: string) {
  return (
    configDirectory ??
    process.env.STODEX_CONFIG_DIR ??
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "stodex")
  ).normalize("NFC")
}
