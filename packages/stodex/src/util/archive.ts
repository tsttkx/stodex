import path from "path"
import { Process } from "./process"

export async function extractZip(zipPath: string, destDir: string) {
  if (process.platform === "win32") {
    // $global:ProgressPreference suppresses PowerShell's blue progress bar popup
    const cmd =
      "$global:ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath $env:STODEX_ARCHIVE_SOURCE -DestinationPath $env:STODEX_ARCHIVE_DESTINATION -Force -ErrorAction Stop"
    await Process.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd], {
      env: {
        STODEX_ARCHIVE_SOURCE: path.resolve(zipPath),
        STODEX_ARCHIVE_DESTINATION: path.resolve(destDir),
      },
    })
    return
  }

  await Process.run(["unzip", "-o", "-q", zipPath, "-d", destDir])
}

export * as Archive from "./archive"
