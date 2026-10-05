import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const windows = process.platform === "win32" ? test : test.skip
for (const scenario of [
  "literal",
  "brackets",
  "wildcard",
  "duplicate",
  "missing",
  "mixed",
  "empty-wildcard",
  "mixed-empty-wildcard",
  "outside-ci",
  "unconfigured-endpoint",
  "unconfigured-account",
  "unconfigured-profile",
  "whitespace-profile",
]) {
  windows(`Windows signing resolves every requested path before loading modules: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stodex-signing-paths-"))
    try {
      const literal = path.join(root, "space folder", "app.exe")
      const bracketed = path.join(root, "[beta]", "app.exe")
      const missing = path.join(root, "missing.exe")
      await Bun.write(literal, "fixture unsigned binary")
      await Bun.write(bracketed, "fixture unsigned binary")
      const harness = path.join(root, "fixture.ps1")
      // Local function boundaries prevent every module installation/import and real
      // signing operation. Only the production path resolution runs against files.
      await Bun.write(
        harness,
        `
function Get-Module { param([switch] $ListAvailable, [string] $Name) [pscustomobject]@{ Version = [version] '0.5.8' } }
function Import-Module { param([string] $Name, [string] $RequiredVersion, [switch] $Force) Write-Output 'IMPORTED' }
function Install-Module { throw 'Unexpected module installation' }
function Install-PackageProvider { throw 'Unexpected package provider installation' }
function Invoke-TrustedSigning { param([string] $Files) Write-Output ('SIGNED:' + $Files) }
$fixturePaths = @(ConvertFrom-Json $env:STODEX_SIGNING_INPUTS)
& ([scriptblock]::Create((Get-Content -LiteralPath $env:STODEX_SIGNING_SOURCE -Raw))) -Path $fixturePaths
`,
      )
      const inputs =
        scenario === "literal"
          ? [literal]
          : scenario === "brackets"
            ? [bracketed]
            : scenario === "wildcard"
              ? [path.join(root, "space folder", "*.exe")]
              : scenario === "duplicate"
                ? [literal, literal]
                : scenario === "mixed"
                  ? [literal, missing]
                  : scenario === "empty-wildcard"
                    ? [path.join(root, "*.dll")]
                    : scenario === "mixed-empty-wildcard"
                      ? [literal, path.join(root, "*.dll")]
                      : [missing]
      const child = Bun.spawn(["pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-File", harness], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GITHUB_ACTIONS: scenario === "outside-ci" ? "false" : "true",
          AZURE_TRUSTED_SIGNING_ENDPOINT: scenario === "unconfigured-endpoint" ? "" : "https://fixture.invalid",
          AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: scenario === "unconfigured-account" ? "" : "fixture-account",
          AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE:
            scenario === "unconfigured-profile" ? "" : scenario === "whitespace-profile" ? "   " : "fixture-profile",
          STODEX_SIGNING_SOURCE: path.resolve(import.meta.dir, "../../../script/sign-windows.ps1"),
          STODEX_SIGNING_INPUTS: JSON.stringify(inputs),
        },
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(await Bun.file(literal).text()).toBe("fixture unsigned binary")
      expect(await Bun.file(bracketed).text()).toBe("fixture unsigned binary")
      if (["missing", "mixed", "empty-wildcard", "mixed-empty-wildcard"].includes(scenario)) {
        expect(code).not.toBe(0)
        expect(stdout).not.toContain("IMPORTED")
        expect(stdout).not.toContain("SIGNED:")
        return
      }
      if (scenario === "outside-ci" || scenario.startsWith("unconfigured-") || scenario === "whitespace-profile") {
        expect(code, stderr).toBe(0)
        expect(stdout).toContain("Skipping Windows signing")
        expect(stdout).not.toContain("IMPORTED")
        expect(stdout).not.toContain("SIGNED:")
        return
      }
      expect(code, stderr).toBe(0)
      expect(stdout.split(/\r?\n/).filter((line) => line.startsWith("SIGNED:"))).toEqual([
        `SIGNED:${scenario === "brackets" ? bracketed : literal}`,
      ])
    } finally {
      if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-signing-paths-"))
        throw new Error(`Unexpected fixture path: ${root}`)
      await rm(root, { recursive: true, force: true })
    }
  })
}
