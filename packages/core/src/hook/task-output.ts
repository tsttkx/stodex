import { constants } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import path from "node:path"

export const DEFAULT_MAX_MEMORY = 8 * 1024 * 1024
export const MAX_DISK_BYTES = 5 * 1024 * 1024 * 1024

export type Progress = {
  readonly lastLines: string
  readonly allLines: string
  readonly totalLines: number
  readonly totalBytes: number
  readonly isIncomplete: boolean
}

class CircularBuffer<T> {
  private readonly buffer: T[]
  private head = 0
  private size = 0

  constructor(private readonly capacity: number) {
    this.buffer = new Array(capacity)
  }

  add(item: T) {
    this.buffer[this.head] = item
    this.head = (this.head + 1) % this.capacity
    if (this.size < this.capacity) this.size++
  }

  getRecent(count: number) {
    const start = this.size < this.capacity ? 0 : this.head
    const available = Math.min(count, this.size)
    return Array.from(
      { length: available },
      (_, index) => this.buffer[(start + this.size - available + index) % this.capacity]!,
    )
  }

  clear() {
    this.buffer.length = 0
    this.head = 0
    this.size = 0
  }
}

class DiskOutput {
  private handle: Awaited<ReturnType<typeof open>> | undefined
  private queue: string[] = []
  private bytesWritten = 0
  private capped = false
  private flushPromise: Promise<void> | undefined
  private flushResolve: (() => void) | undefined
  private failure: unknown

  constructor(private readonly outputPath: string) {}

  append(content: string) {
    if (this.capped) return
    this.bytesWritten += content.length
    if (this.bytesWritten > MAX_DISK_BYTES) {
      this.capped = true
      this.queue.push("\n[output truncated: exceeded 5GB disk cap]\n")
    } else {
      this.queue.push(content)
    }
    if (this.flushPromise) return
    this.flushPromise = new Promise((resolve) => {
      this.flushResolve = resolve
    })
    void this.drain()
  }

  async flush() {
    await this.flushPromise
    if (this.failure) throw this.failure
  }

  cancel() {
    this.queue.length = 0
  }

  private async drainAll() {
    while (true) {
      try {
        if (!this.handle) {
          await mkdir(path.dirname(this.outputPath), { recursive: true })
          this.handle = await open(
            this.outputPath,
            process.platform === "win32"
              ? "a"
              : constants.O_WRONLY |
                  constants.O_APPEND |
                  constants.O_CREAT |
                  (constants.O_NOFOLLOW ?? 0),
          )
        }
        while (this.queue.length > 0) await this.writeAll()
      } finally {
        if (this.handle) {
          const handle = this.handle
          this.handle = undefined
          await handle.close()
        }
      }
      if (this.queue.length === 0) return
    }
  }

  private writeAll() {
    return this.handle!.appendFile(this.queueToBuffer())
  }

  private queueToBuffer() {
    const queue = this.queue.splice(0, this.queue.length)
    const buffer = Buffer.allocUnsafe(queue.reduce((total, value) => total + Buffer.byteLength(value, "utf8"), 0))
    queue.reduce((offset, value) => offset + buffer.write(value, offset, "utf8"), 0)
    return buffer
  }

  private async drain() {
    try {
      await this.drainAll()
    } catch {
      try {
        await this.drainAll()
      } catch (error) {
        this.failure = error
      }
    } finally {
      const resolve = this.flushResolve!
      this.flushPromise = undefined
      this.flushResolve = undefined
      resolve()
    }
  }
}

/** Claude TaskOutput pipe mode with one combined stdout/stderr memory budget. */
export class TaskOutput {
  private stdout = ""
  private stderr = ""
  private disk: DiskOutput | undefined
  private readonly recentLines = new CircularBuffer<string>(1_000)
  private totalLineCount = 0
  private totalByteCount = 0

  constructor(
    readonly outputPath: string,
    private readonly onProgress?: (progress: Progress) => void,
    private readonly maxMemory = DEFAULT_MAX_MEMORY,
  ) {}

  writeStdout(data: string) {
    this.write(data, false)
  }

  writeStderr(data: string) {
    this.write(data, true)
  }

  spillToDisk() {
    if (!this.disk) this.spill(undefined, undefined)
  }

  async getStdout() {
    if (!this.disk) return this.stdout
    const tail = this.recentLines.getRecent(5).join("\n")
    const notice = `\nOutput truncated (${Math.round(this.totalByteCount / 1024)}KB total). Full output saved to: ${this.outputPath}`
    return tail ? tail + notice : notice.trimStart()
  }

  getStderr() {
    return this.disk ? "" : this.stderr
  }

  get isOverflowed() {
    return this.disk !== undefined
  }

  get totalBytes() {
    return this.totalByteCount
  }

  async flush() {
    await this.disk?.flush()
  }

  clear() {
    this.stdout = ""
    this.stderr = ""
    this.recentLines.clear()
    this.disk?.cancel()
  }

  private write(data: string, isStderr: boolean) {
    this.totalByteCount += data.length
    this.updateProgress(data)
    if (this.disk) {
      this.disk.append(isStderr ? `[stderr] ${data}` : data)
      return
    }
    if (this.stdout.length + this.stderr.length + data.length > this.maxMemory) {
      this.spill(isStderr ? data : undefined, isStderr ? undefined : data)
      return
    }
    if (isStderr) this.stderr += data
    else this.stdout += data
  }

  private updateProgress(data: string) {
    const lines: string[] = []
    let extractedBytes = 0
    let lineCount = 0
    let position = data.length
    while (position > 0) {
      const previous = data.lastIndexOf("\n", position - 1)
      if (previous === -1) break
      lineCount++
      if (lines.length < 100 && extractedBytes < 4_096) {
        const length = position - previous - 1
        if (length > 0 && length <= 4_096 - extractedBytes) {
          const line = data.slice(previous + 1, position)
          if (line.trim()) {
            lines.push(Buffer.from(line).toString())
            extractedBytes += length
          }
        }
      }
      position = previous
    }
    this.totalLineCount += lineCount
    lines.toReversed().forEach((line) => this.recentLines.add(line))
    if (!this.onProgress || lines.length === 0) return
    this.onProgress({
      lastLines: this.recentLines.getRecent(5).join("\n"),
      allLines: this.recentLines.getRecent(100).join("\n"),
      totalLines: this.totalLineCount,
      totalBytes: this.totalByteCount,
      isIncomplete: this.disk !== undefined,
    })
  }

  private spill(stderrChunk: string | undefined, stdoutChunk: string | undefined) {
    this.disk = new DiskOutput(this.outputPath)
    if (this.stdout) {
      this.disk.append(this.stdout)
      this.stdout = ""
    }
    if (this.stderr) {
      this.disk.append(`[stderr] ${this.stderr}`)
      this.stderr = ""
    }
    if (stdoutChunk) this.disk.append(stdoutChunk)
    if (stderrChunk) this.disk.append(`[stderr] ${stderrChunk}`)
  }
}
