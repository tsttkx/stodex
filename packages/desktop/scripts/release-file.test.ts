import { expect, test } from "bun:test"
import { releaseFileRequest } from "./release-file"

test("external fallback downloads do not receive the GitHub token", () => {
  const request = releaseFileRequest(
    "https://downloads.example.com/installer.exe",
    "windows",
    new Map(),
    "fixture-token",
  )
  expect(request.name).toBe("installer.exe")
  expect(request.url).toBe("https://downloads.example.com/installer.exe")
  expect(new Headers(request.headers).get("authorization")).toBeNull()
})

test("release assets use authenticated GitHub API downloads", () => {
  const endpoint = "https://api.github.com/repos/example/stodex/releases/assets/123"
  const request = releaseFileRequest(
    "https://github.com/example/stodex/releases/download/v1/app%20setup.exe",
    "windows",
    new Map([["app setup.exe", { url: endpoint }]]),
    "fixture-token",
  )
  expect(request.name).toBe("app setup.exe")
  expect(request.url).toBe(endpoint)
  expect(new Headers(request.headers).get("authorization")).toBe("token fixture-token")
  expect(new Headers(request.headers).get("accept")).toBe("application/octet-stream")
})

test.each([
  "..%2Foutside.exe",
  "..%5Coutside.exe",
  "name%3Astream.exe",
  "file%00.exe",
  "installer.exe%20",
  "installer.exe.",
  "",
])("rejects unsafe decoded release filename %j", (name) => {
  expect(() =>
    releaseFileRequest(`https://downloads.example.com/${name}`, "windows", new Map(), "fixture-token"),
  ).toThrow("Invalid release filename")
})

test.each([
  "https://external.example.com/asset",
  "http://api.github.com/asset",
  "https://api.github.com.external.example.com/asset",
])("rejects authenticated asset endpoint %j", (url) => {
  expect(() =>
    releaseFileRequest(
      "https://github.com/example/stodex/installer.exe",
      "windows",
      new Map([["installer.exe", { url }]]),
      "fixture-token",
    ),
  ).toThrow("Invalid release asset URL")
})
