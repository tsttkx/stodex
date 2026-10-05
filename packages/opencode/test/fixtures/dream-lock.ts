import path from "node:path"
import { MemoryDreamLock } from "../../src/memory/dream-lock"

const root = process.argv[2]
const name = process.argv[3]
await Bun.write(path.join(root, `ready-${name}`), "ready")
while (!(await Bun.file(path.join(root, "start")).exists())) await Bun.sleep(10)
const prior = await MemoryDreamLock.tryAcquire(path.join(root, "memory"))
await Bun.write(path.join(root, `result-${name}.json`), JSON.stringify({ prior, pid: process.pid }))
while (!(await Bun.file(path.join(root, "release")).exists())) await Bun.sleep(10)
process.exit(0)
