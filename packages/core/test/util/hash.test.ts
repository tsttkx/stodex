import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Hash } from "../../src/util/hash"

test.each(["", "abc", "目录/模型🔒\u0000", Buffer.from([0, 255, 128, 127, 13, 10]), "cache-key".repeat(10000)])(
  "native hashes retain existing cache and lock identities for %#",
  (input) => {
    expect(Hash.fast(input)).toBe(createHash("sha1").update(input).digest("hex"))
    expect(Hash.sha256(input)).toBe(createHash("sha256").update(input).digest("hex"))
  },
)
