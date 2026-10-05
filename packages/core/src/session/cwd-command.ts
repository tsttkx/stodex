import { quote } from "shell-quote"
import { Shell } from "../shell"

export function trackedCommand(shell: string, command: string, cwdFile: string, prefix?: string) {
  if (Shell.ps(shell)) {
    const target = cwdFile.replace(/'/g, "''")
    return `${prefix ? `${prefix}\n` : ""}${command}\n; $_ec = if ($?) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }\n; (Get-Location).Path | Out-File -FilePath '${target}' -Encoding utf8 -NoNewline\n; exit $_ec`
  }
  if (!Shell.posix(shell)) return `${prefix ? `${prefix} && ` : ""}${command} && cd > "${cwdFile.replace(/"/g, '""')}"`
  const target =
    process.platform === "win32"
      ? cwdFile.startsWith("\\\\")
        ? cwdFile.replace(/\\/g, "/")
        : cwdFile.replace(/^([A-Za-z]):[/\\]/, (_, drive: string) => `/${drive.toLowerCase()}/`).replace(/\\/g, "/")
      : cwdFile
  return `${prefix ? `${prefix} && ` : ""}eval ${quoteShellCommand(command)}\n_stodex_exit=$?\npwd -P${process.platform === "win32" ? " -W" : ""} >| ${quote([target])}\nexit "$_stodex_exit"`
}

function quoteShellCommand(command: string) {
  if (containsHeredoc(command) || containsMultilineString(command)) return `'${command.replace(/'/g, "'\"'\"'")}'`
  return quote([command])
}

function containsHeredoc(command: string) {
  if (/\d\s*<<\s*\d/.test(command) || /\[\[\s*\d+\s*<<\s*\d+\s*\]\]/.test(command) || /\$\(\(.*<<.*\)\)/.test(command))
    return false
  return /<<-?\s*(?:(['"]?)(\w+)\1|\\(\w+))/.test(command)
}

function containsMultilineString(command: string) {
  return /'(?:[^'\\]|\\.)*\n(?:[^'\\]|\\.)*'/.test(command) || /"(?:[^"\\]|\\.)*\n(?:[^"\\]|\\.)*"/.test(command)
}
