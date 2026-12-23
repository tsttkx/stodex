#!/usr/bin/env bun

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { join, resolve } from "node:path"
import { releaseSource } from "../release-source"
import { verifyUpdateBytes, verifyWindowsInstaller, windowsReleaseFile } from "../src/main/windows-update"

// Only the private Windows signing job has permission to push these three files.
const env = process.env
assert.equal(env.GITHUB_ACTIONS, "true")
assert.equal(env.GITHUB_REPOSITORY, "tsttkx/stodex")
assert.equal(env.GITHUB_REF, "refs/heads/terminal-continuity")
assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch")
assert.equal(env.STODEX_CHANNEL, "prod")
assert.equal(env.STODEX_PUBLISH_WINDOWS, "true")
assert(env.GH_TOKEN && env.STODEX_WINDOWS_PUBLISHER && env.STODEX_DESKTOP_UNSIGNED !== "1")
const source = releaseSource("prod")
const repository = source.owner + "/" + source.repo
assert.equal(repository, "tsttkx/stodex-releases")
const [directory, report] = Bun.argv.slice(2)
assert(directory && report)
const audit = await Bun.file(report).json()
assert.equal(audit.signatureRejected, false)
assert.equal(audit.version, env.STODEX_VERSION)
assert.deepEqual(audit.source, source)
const tag = "v" + audit.version
const root = resolve(directory)
const manifest = join(root, "latest.yml")
const info = Bun.YAML.parse(await Bun.file(manifest).text())
assert(info && typeof info === "object" && "files" in info && Array.isArray(info.files))
assert("version" in info && typeof info.version === "string" && info.version === audit.version)
assert(!("tag" in info) && info.files.length === 1)
const expected = windowsReleaseFile({ ...info, tag, version: info.version, files: info.files })
const installer = join(root, expected.name)
assert.equal(installer, audit.installer)
assert.equal(expected.sha512, audit.sha512)
await verifyUpdateBytes(installer, expected)
await verifyWindowsInstaller(installer, env.STODEX_WINDOWS_PUBLISHER, "Stodex", audit.version)
const files = [installer, installer + ".blockmap", manifest]
const hashes = await Promise.all(files.map(async file => {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}))
assert.deepEqual(hashes, [audit.sha256, audit.blockmapSha256, audit.manifestSha256])

// Use the public repo's own default branch. Never push the source commit or copy its tags.
const repo = await gh(["api", "repos/" + repository])
assert(repo.full_name === repository && repo.visibility === "public" && !repo.fork && !repo.archived)
const releases = await gh(["api", "repos/" + repository + "/releases?per_page=100"])
assert(!releases.some((release: { tag_name: string }) => release.tag_name === tag))
for (const release of releases) {
  if (release.draft || release.prerelease) continue
  assert(/^v\d+\.\d+\.\d+$/.test(release.tag_name) && Bun.semver.order(audit.version, release.tag_name.slice(1)) === 1,
    "Release version must increase")
}
const notes = [
  "Windows x64 · 下载 " + expected.name + "，按向导选择独立的安装目录。",
  "请核对 Windows 数字签名和发布者 " + env.STODEX_WINDOWS_PUBLISHER + "。",
  "SHA-256  " + audit.sha256,
].join("\n\n")
await gh(["release", "create", tag, "--repo", repository, "--target", repo.default_branch,
  "--draft", "--title", "Stodex " + audit.version, "--notes", notes, ...files], false)
const staged = await gh(["api", "repos/" + repository + "/releases?per_page=100"])
const drafts = staged.filter((item: { tag_name: string }) => item.tag_name === tag)
assert.equal(drafts.length, 1)
const [draft] = drafts
assert(draft.draft && !draft.prerelease && draft.target_commitish === repo.default_branch)
const assets = await gh(["api", "repos/" + repository + "/releases/" + draft.id + "/assets"])
assert.equal(assets.length, files.length)
for (const [index, name] of [expected.name, expected.name + ".blockmap", "latest.yml"].entries()) {
  const asset = assets.find((item: { name: string }) => item.name === name)
  assert(asset?.state === "uploaded" && asset.digest === "sha256:" + hashes[index])
}
const published = await gh(["api", "--method", "PATCH", "repos/" + repository + "/releases/" + draft.id,
  "-F", "draft=false", "-f", "make_latest=true"])
assert(published.tag_name === tag && !published.draft && !published.prerelease)
console.log("Published https://github.com/" + repository + "/releases/tag/" + tag)

async function gh(args: string[], json = true) {
  const command = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "inherit", env: { ...env, GH_HOST: "github.com" } })
  const output = await new Response(command.stdout).text()
  assert.equal(await command.exited, 0, "GitHub release operation failed")
  if (json) return JSON.parse(output)
}
