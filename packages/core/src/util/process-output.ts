type Utf8State = "valid" | "invalid" | "incomplete"

const empty = (): Uint8Array<ArrayBufferLike> => new Uint8Array(0)

const join = (left: Uint8Array, right: Uint8Array): Uint8Array<ArrayBufferLike> => {
  if (left.length === 0) return right
  if (right.length === 0) return left
  const result = new Uint8Array(left.length + right.length)
  result.set(left)
  result.set(right, left.length)
  return result
}

const continuation = (byte: number) => byte >= 0x80 && byte <= 0xbf

const textDecoder = (encoding: string) =>
  new (TextDecoder as unknown as { new (label?: string): TextDecoder })(encoding)

function utf8State(bytes: Uint8Array): Utf8State {
  for (let index = 0; index < bytes.length; ) {
    const first = bytes[index]
    if (first <= 0x7f) {
      index++
      continue
    }

    const width =
      first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0
    if (width === 0) return "invalid"

    const available = bytes.length - index
    const second = bytes[index + 1]
    if (available > 1) {
      if (!continuation(second)) return "invalid"
      if (first === 0xe0 && second < 0xa0) return "invalid"
      if (first === 0xed && second > 0x9f) return "invalid"
      if (first === 0xf0 && second < 0x90) return "invalid"
      if (first === 0xf4 && second > 0x8f) return "invalid"
    }
    for (let offset = 2; offset < Math.min(width, available); offset++) {
      if (!continuation(bytes[index + offset])) return "invalid"
    }
    if (available < width) return "incomplete"
    index += width
  }
  return "valid"
}

const utf8 = (bytes: Uint8Array, stream = false) => new TextDecoder("utf-8").decode(bytes, { stream })

export function decodeProcessOutput(bytes: Uint8Array, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32" || utf8State(bytes) !== "invalid") return utf8(bytes)
  return textDecoder("gb18030").decode(bytes)
}

export function createProcessOutputDecoder(platform: NodeJS.Platform = process.platform) {
  let pending = empty()
  let decoder = platform === "win32" ? undefined : new TextDecoder("utf-8")

  return {
    write(bytes: Uint8Array) {
      if (decoder) return decoder.decode(bytes, { stream: true })

      const next = join(pending, bytes)
      if (next.every((byte) => byte <= 0x7f)) {
        pending = empty()
        return utf8(next)
      }

      const state = utf8State(next)
      if (state === "incomplete") {
        pending = next
        return ""
      }
      if (state === "valid" && !next.includes(0x0a) && next.length < 256) {
        pending = next
        return ""
      }

      decoder = textDecoder(state === "invalid" ? "gb18030" : "utf-8")
      pending = empty()
      return decoder.decode(next, { stream: true })
    },
    end() {
      if (!decoder) {
        const result = decodeProcessOutput(pending, platform)
        pending = empty()
        return result
      }
      return decoder.decode()
    },
  }
}
