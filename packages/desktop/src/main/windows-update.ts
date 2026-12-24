import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat } from "node:fs/promises"
import { basename, join } from "node:path"
import { promisify } from "node:util"

type FileInfo = { url: string; sha512: string; size?: number }

export function windowsReleaseFile(info: { version: string; files: FileInfo[] }) {
  if (!/^\d+\.\d+\.\d+$/.test(info.version) || !("tag" in info) || info.tag !== "v" + info.version ||
      "packages" in info || "isAdminRightsRequired" in info && info.isAdminRightsRequired !== false)
    throw new Error("更新版本与发布标签不一致，或安装方式不受支持。")
  return windowsUpdateFile(info.files)
}

export function windowsUpdateFile(files: FileInfo[], arch = process.arch) {
  const name = "stodex-desktop-win-" + arch + ".exe"
  // electron-updater selects the first URL containing the architecture. Reject
  // aliases and additional executables before it can choose a different URL.
  if (!Array.isArray(files) || files.some(file => !file || typeof file.url !== "string" ||
    !/^stodex-desktop-win-(?:x64|arm64)\.exe$/.test(file.url) ||
    "isAdminRightsRequired" in file && file.isAdminRightsRequired !== false))
    throw new Error("更新清单包含无法确认来源的 Windows 安装包。")
  const matches = files.filter(file => file.url === name)
  const entry = matches[0]
  if (matches.length !== 1 || !entry || !/^[A-Za-z0-9+/]{86}==$/.test(entry.sha512) ||
    !entry.size || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    throw new Error("更新清单缺少匹配的 Windows 安装包或校验信息。")
  }
  return { name, size: entry.size, sha512: entry.sha512 }
}

export async function verifyUpdateBytes(
  file: string,
  expected: ReturnType<typeof windowsUpdateFile>,
  options?: { signal: AbortSignal; progress: (percent: number) => void },
) {
  const info = await lstat(file)
  if (basename(file) !== expected.name || !info.isFile() || info.nlink !== 1 || info.size !== expected.size)
    throw new Error("更新文件不完整或已替换，请重新检查更新。")
  const hash = createHash("sha512")
  const stream = createReadStream(file, { signal: options?.signal })
  let bytes = 0
  let reported = 0
  for await (const chunk of stream) {
    hash.update(chunk)
    if (!options) continue
    bytes += chunk.byteLength
    const percent = Math.floor(100 * bytes / expected.size)
    if (percent <= reported || percent >= 100) continue
    reported = percent
    options.progress(percent)
  }
  if (hash.digest("base64") !== expected.sha512) throw new Error("更新文件校验失败，请重新检查更新。")
  options?.progress(100)
}

// The downloader can reuse a cached file. Recheck publisher, product and version
// even on a cache hit, and again just before allowing NSIS to run.
export async function verifyWindowsInstaller(file: string, publisher: string, product: string, version: string) {
  if (!publisher || !product || !version || !process.env.SystemRoot || process.platform !== "win32")
    throw new Error("未配置可验证的 Windows 发布者，已停止安装。")
  const command = [
    "$ErrorActionPreference = 'Stop'",
    // A parent PowerShell 7 session can otherwise shadow the Windows 5.1 security module.
    "$env:PSModulePath = $PSHOME + '\\Modules'",
    "$file = $env:STODEX_INSTALLER_PATH",
    "$signature = Get-AuthenticodeSignature -LiteralPath $file",
    "if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode') { exit 1 }",
    "if ($signature.SignerCertificate.GetNameInfo('SimpleName', $false) -cne $env:STODEX_EXPECTED_PUBLISHER) { exit 2 }",
    "$version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($file)",
    "if ($version.ProductName -cne $env:STODEX_EXPECTED_PRODUCT -or $version.ProductVersion -cne $env:STODEX_EXPECTED_VERSION) { exit 3 }",
  ].join("; ")
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  await promisify(execFile)(shell, ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", command], {
    windowsHide: true,
    timeout: 30_000,
    env: {
      ...process.env,
      STODEX_INSTALLER_PATH: file,
      STODEX_EXPECTED_PUBLISHER: publisher,
      STODEX_EXPECTED_PRODUCT: product,
      STODEX_EXPECTED_VERSION: version,
    },
  }).catch(() => {
    throw new Error("无法确认 Windows 安装包的签名、发布者或版本，已停止安装。")
  })
}
