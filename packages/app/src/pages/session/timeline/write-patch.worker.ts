import { structuredPatch } from "diff"
import { summarizeWrite, type WriteRevision } from "./write-patch"

self.onmessage = (event: MessageEvent<{ id: number; revision: WriteRevision }>) => {
  const { id, revision } = event.data
  const patch = structuredPatch(revision.file, revision.file, revision.before, revision.after)
  self.postMessage({ id, diff: summarizeWrite(revision, patch) })
}
