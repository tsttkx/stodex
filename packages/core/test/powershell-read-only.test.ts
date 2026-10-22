import { expect, test } from "bun:test"
import { isReadOnlyPowerShellCommand, isReadOnlyPowerShellFileRead } from "../src/tool/powershell-read-only"

test.each([
  String.raw`Get-Content -Raw "D:\project\.stodex\executions\exe_old\plan\milestone-review-phase-1.md"`,
  String.raw`get-content -LiteralPath 'D:\project\交付说明.md' -Encoding utf8`,
  String.raw`Get-Content -LiteralPath 'D:\project\O''Brien.md'`,
  "Get-Content -Path report.md -Tail 20",
  "Get-Content report.md | Select-String -Pattern PASS",
  "Get-ChildItem -LiteralPath . -File -Recurse",
  String.raw`Get-ChildItem -Recurse "D:\project\exam3\_verification\replacement-05" -ErrorAction SilentlyContinue | Select-Object FullName,Length | Format-Table -AutoSize`,
  "Get-ChildItem . | select -Property Name,Length -First 5 | ft -AutoSize",
  "Get-Item report.md | Format-List -Property Name,Length",
  "Get-Item -LiteralPath report.md",
  "Test-Path -LiteralPath report.md -PathType Leaf",
  "Resolve-Path -LiteralPath report.md",
  "Get-Location",
  "gc report.md",
  "cat report.md",
  "dir .",
])("recognizes a literal PowerShell read: %s", (command) => {
  expect(isReadOnlyPowerShellCommand(command, process.cwd())).toBe(true)
  expect(isReadOnlyPowerShellFileRead(command)).toBe(true)
})

test.each([
  "",
  "Set-Content report.md changed",
  "Remove-Item report.md",
  "Get-Content report.md | Set-Content copy.md",
  "Get-Content report.md; Set-Content copy.md changed",
  "Get-Content report.md\nSet-Content copy.md changed",
  "Get-Content report.md > copy.md",
  "Get-Content report.md 2> errors.txt",
  'Get-Content "$(Set-Content copy.md changed)"',
  "Get-Content (Set-Content copy.md changed)",
  "Get-Content { Set-Content copy.md changed }",
  "Get-Content $path",
  "Get-Content @args",
  "Get-Content report.md && Set-Content copy.md changed",
  "Get-Content report.md || Set-Content copy.md changed",
  "Get-Content report.md &",
  "& Get-Content report.md",
  "Get-Content -UnknownFlag report.md",
  "Get-Content -ea Stop report.md",
  "Get-Content --% report.md",
  'Get-Content "unterminated',
  'Get-Content "report"".md"',
  "Get-Content report.md |",
  "Get-Content report.md | Invoke-Expression",
  "Get-ChildItem . | Select-Object @{Name='x';Expression={Remove-Item report.md}}",
  "Get-ChildItem . | Format-Table @{Expression={Set-Content report.md changed}}",
  "Get-ChildItem . | Select-Object Name | Set-Content copy.md",
  "Get-ChildItem . | Format-List > copy.md",
  "Get-ChildItem . | Select-Object Name -OutVariable result",
  "Get-Content report.md `\n| Set-Content copy.md",
  "Get-Content report.md -OutVariable result",
  "Get-Content report.md -Raw:$true",
  ". Get-Content report.md",
  "Get-Content\u0000 report.md",
  "Get-Content report.md\u2028Set-Content copy.md changed",
  "git status; Set-Content report.md changed",
  'git status "$(Set-Content report.md changed)"',
  "git checkout other",
  "git reset --hard",
  "rg --pre pwsh report",
  "git status > report.md",
])("does not treat mixed or uncertain syntax as a read: %s", (command) => {
  expect(isReadOnlyPowerShellCommand(command, process.cwd())).toBe(false)
  expect(isReadOnlyPowerShellFileRead(command)).toBe(false)
})

test.each(["git status", "git diff --stat", "rg -n PASS report.md"])(
  "preserves native read checks without relaxing the existing Git destination guard: %s",
  (command) => {
    expect(isReadOnlyPowerShellCommand(command, process.cwd())).toBe(true)
    expect(isReadOnlyPowerShellFileRead(command)).toBe(false)
  },
)
