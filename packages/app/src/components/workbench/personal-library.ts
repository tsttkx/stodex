import { queryOptions } from "@tanstack/solid-query"
import type { ServerSDK } from "@/context/server-sdk"

export const personalLibraryQuery = (sdk: ServerSDK) => queryOptions({
  queryKey: [sdk.scope, "personal-library"],
  queryFn: async ({ signal }) => (await sdk.createClient({}).workbench.initializeLibrary(
    { importProject: false }, { signal, throwOnError: true },
  )).data.directory,
  staleTime: Infinity,
  retry: false,
})

export const readLibraryUploadBytes = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "")
  reader.onerror = () => reject(reader.error)
  reader.onabort = () => reject(new DOMException("File reading was aborted", "AbortError"))
  reader.readAsDataURL(blob)
})
