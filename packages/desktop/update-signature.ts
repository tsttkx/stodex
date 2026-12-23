import { verify } from "node:crypto"

// Only the release operator holds the matching DPAPI-protected private key.
const publicKey = "MCowBQYDK2VwAyEApazYAm/4K5cNhp4GVNDr7zjsW6hcV/BS7BlJY8AMO2I="

type Installer = { name: string; size: number; sha512: string }

export function releaseSignatureData(version: string, file: Installer) {
  return Buffer.from(JSON.stringify(["Stodex Windows update v1", version, file.name, file.size, file.sha512]))
}

export function verifyReleaseSignature(info: { version: string; stodexSignature?: unknown }, file: Installer): void {
  const signature = info.stodexSignature
  if (
    typeof signature !== "string" ||
    !/^[A-Za-z0-9+/]{85}[AQgw]==$/.test(signature) ||
    !verify(
      null,
      releaseSignatureData(info.version, file),
      { key: Buffer.from(publicKey, "base64"), type: "spki", format: "der" },
      Buffer.from(signature, "base64"),
    )
  ) throw new Error("更新签名缺失或无效，已停止更新。")
}
