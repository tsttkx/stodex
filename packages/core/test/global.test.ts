import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { xdgData } from "xdg-basedir"
import { Global } from "@stodex-ai/core/global"
import { SessionPlan } from "@stodex-ai/core/session/plan"

describe("global paths", () => {
  test("tmp path is under the system temp directory", () => {
    expect(Global.Path.tmp).toBe(path.join(os.tmpdir(), "stodex"))
    expect(Global.make().tmp).toBe(Global.Path.tmp)
  })

  test("tmp path is created on module load", async () => {
    expect((await fs.stat(Global.Path.tmp)).isDirectory()).toBe(true)
  })

  test("Stodex Plan resolver creates its directory", async () => {
    expect(Global.Path.data).toBe(path.join(xdgData!, "stodex"))
    expect(Global.Path.plans).toBe(path.join(Global.Path.config, "plans"))
    expect(SessionPlan.getPlansDirectory()).toBe(Global.Path.plans)
    expect(SessionPlan.getPlanFilePath({ slug: "kind-lagoon", timeCreated: 1787848681359 })).toBe(
      path.join(Global.Path.plans, "1787848681359-kind-lagoon.md"),
    )
    expect((await fs.stat(Global.Path.plans)).isDirectory()).toBe(true)
  })

  test("explicit config overrides the environment and keeps plans under the selected root", () => {
    const stodex = process.env.STODEX_CONFIG_DIR
    try {
      process.env.STODEX_CONFIG_DIR = path.join(os.tmpdir(), "stodex-primary")
      expect(Global.make().config).toBe(process.env.STODEX_CONFIG_DIR)
      expect(Global.make().plans).toBe(path.join(process.env.STODEX_CONFIG_DIR, "plans"))
      expect(Global.make({ config: path.join(os.tmpdir(), "stodex-explicit") }).config).toBe(
        path.join(os.tmpdir(), "stodex-explicit"),
      )
      expect(Global.make({ config: path.join(os.tmpdir(), "stodex-explicit") }).plans).toBe(
        path.join(os.tmpdir(), "stodex-explicit", "plans"),
      )
      expect(Global.make({ plans: path.join(os.tmpdir(), "stodex-plans") }).plans).toBe(
        path.join(os.tmpdir(), "stodex-plans"),
      )
    } finally {
      if (stodex === undefined) delete process.env.STODEX_CONFIG_DIR
      else process.env.STODEX_CONFIG_DIR = stodex
    }
  })
})
