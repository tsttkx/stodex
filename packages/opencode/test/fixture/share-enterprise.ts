import { mock } from "bun:test"
import path from "node:path"

// Reuse the Enterprise object-storage boundary while keeping its real Share and CAS implementation.
const specifier = Bun.resolveSync("aws4fetch", path.resolve(import.meta.dir, "../../../enterprise"))
const { AwsV4Signer } = await import(specifier)
const { cloud } = await import("../../../enterprise/test/storage-fixture")
mock.module(specifier, () => ({
  AwsV4Signer,
  AwsClient: class {
    fetch = cloud.fetch.bind(cloud)
  },
}))
const { Share } = await import("../../../enterprise/src/core/share")
export { Share }
