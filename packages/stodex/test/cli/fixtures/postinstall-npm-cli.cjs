const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const args = process.argv.slice(2)
assert.equal(args[0], "install")
for (const flag of ["--ignore-scripts", "--no-save", "--loglevel=error"]) assert(args.includes(flag))
const prefix = args[args.indexOf("--prefix") + 1]
assert(path.relative(process.env.STODEX_INSTALL_FIXTURE_ROOT, prefix).split(path.sep)[0] !== "..")
fs.appendFileSync(process.env.STODEX_INSTALL_FIXTURE_LOG, JSON.stringify(args) + "\n")
if (process.env.STODEX_INSTALL_FIXTURE_FAIL === "1") {
  console.error("Local npm fixture refused the install")
  process.exit(17)
}
const spec = args.at(-1)
assert(spec.endsWith("@0.0.0-postinstall-test"))
const directory = path.join(prefix, "node_modules", spec.slice(0, spec.lastIndexOf("@")), "bin")
fs.mkdirSync(directory, { recursive: true })
fs.copyFileSync(
  process.env.STODEX_INSTALL_FIXTURE_BINARY,
  path.join(directory, process.platform === "win32" ? "stodex.exe" : "stodex"),
)
