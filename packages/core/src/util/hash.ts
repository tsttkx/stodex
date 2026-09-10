export namespace Hash {
  export function fast(input: string | Buffer): string {
    return new Bun.CryptoHasher("sha1").update(input).digest("hex")
  }

  export function sha256(input: string | Buffer): string {
    return new Bun.CryptoHasher("sha256").update(input).digest("hex")
  }
}
