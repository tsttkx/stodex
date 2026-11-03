#!/usr/bin/env bun
import { Script } from "@stodex-ai/script"
import { $ } from "bun"
import pkg from "../package.json"
import { preparePluginPackage } from "./prepare"

if ((await $`npm view ${pkg.name}@${Script.version} version`.nothrow()).exitCode === 0) {
  console.log(`already published ${pkg.name}@${Script.version}`)
} else {
  const prepared = await preparePluginPackage({ version: Script.version, pack: true })
  if (!prepared.tarball) throw new Error(`No tarball prepared for ${pkg.name}`)
  await $`npm publish ${prepared.tarball} --tag ${Script.channel} --access public`
}
