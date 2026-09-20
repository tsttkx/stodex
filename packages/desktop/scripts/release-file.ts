export function releaseFileRequest(
  url: string,
  key: string,
  assets: ReadonlyMap<string, { url: string }>,
  token: string,
) {
  const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? key)
  if (!name || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name)) {
    throw new Error("Invalid release filename")
  }
  const asset = assets.get(name)
  const headers = new Headers()
  if (asset) {
    if (new URL(asset.url).origin !== "https://api.github.com") throw new Error("Invalid release asset URL")
    headers.set("Authorization", `token ${token}`)
    headers.set("Accept", "application/octet-stream")
  }
  return {
    name,
    url: asset?.url ?? url,
    headers,
  }
}
