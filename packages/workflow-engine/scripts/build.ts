import { cp, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const ROOT = new URL('../', import.meta.url)
const DIST = new URL('../dist/', import.meta.url)

await rm(DIST, { recursive: true, force: true })
await mkdir(DIST, { recursive: true })

// Emit dist/**/*.js + dist/**/*.d.ts (+ maps) via tsc.
const proc = Bun.spawn(['bunx', 'tsc', '-p', 'tsconfig.build.json'], {
  cwd: fileURLToPath(ROOT),
  stdout: 'inherit',
  stderr: 'inherit',
})
const exitCode = await proc.exited
if (exitCode !== 0) {
  console.error('tsc emit failed')
  process.exit(exitCode)
}

await cp(new URL('src/engine/assets/', ROOT), new URL('engine/assets/', DIST), { recursive: true })
console.log('✓ build complete')
