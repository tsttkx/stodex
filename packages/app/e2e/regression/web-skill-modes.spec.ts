import { expect, test, type Page } from "@playwright/test"
import type { SkillMode, SkillV2Info } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

async function setup(
  page: Page,
  options: {
    fail?: boolean
    delayed?: boolean
    restricted?: boolean
    many?: boolean
    noModel?: boolean
    busy?: boolean
  } = {},
) {
  await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: options.noModel ? { all: [], default: {}, connected: [] } : fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [fixture.sourceID]: { type: options.busy ? "busy" : "idle" } },
  })
  const skills: SkillV2Info[] = (
    options.many
      ? Array.from({ length: 45 }, (_, index) => `skill-${String(index).padStart(2, "0")}`)
      : ["mode-audit", "other-skill"]
  ).map((name, index) => ({
    name,
    content: `# ${name}`,
    description: `Review ${name} ` + "code ".repeat(index + 1),
    mode: options.restricted ? "user-only" : "on",
    location: `${fixture.directory}/.stodex/skills/${name}/SKILL.md`,
    ...(options.restricted ? { disableModelInvocation: true } : {}),
  }))
  const state = {
    fail: options.fail ?? false,
    reads: 0,
    patches: [] as { name: string; mode: SkillMode; directory?: string }[],
    directories: [] as (string | null)[],
    admissions: [] as string[],
  }
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === "POST" && (path === "/session" || /\/(prompt|prompt_async|command|input)$/.test(path)))
      state.admissions.push(path)
  })
  const gate = Promise.withResolvers<void>()
  const applied = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/path",
    (route) =>
      route.fulfill({
        json: {
          home: "C:/User",
          config: "C:/User/config",
          directory: fixture.directory,
          worktree: fixture.directory,
          state: "C:/User/state",
        },
      }),
  )
  await page.route(
    (url) => url.pathname === "/api/skill",
    (route) => {
      state.directories.push(new URL(route.request().url()).searchParams.get("location[directory]"))
      return route.fulfill({ json: { data: skills } })
    },
  )
  await page.route(
    (url) => url.pathname === "/api/skill/mode",
    async (route) => {
      const patch = route.request().postDataJSON() as { name: string; mode: SkillMode }
      const query = new URL(route.request().url()).searchParams
      state.patches.push({
        ...patch,
        directory: query.get("location[directory]") ?? undefined,
      })
      if (options.delayed) await gate.promise
      if (state.fail) return route.fulfill({ status: 503, json: { message: "Skill settings unavailable" } })
      const skill = skills.find((item) => item.name === patch.name)!
      skill.mode = options.restricted && patch.mode !== "off" ? "user-only" : patch.mode
      applied.resolve()
      return route.fulfill({ json: { data: skills } })
    },
  )
  await page.route(
    (url) => url.pathname === "/command",
    (route) => {
      state.reads++
      return route.fulfill({
        json: skills
          .filter((skill) => skill.mode !== "off")
          .map((skill) => ({
            name: skill.name,
            description: skill.description,
            template: skill.content,
            source: "skill",
          })),
      })
    },
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  return { state, gate, applied: applied.promise }
}

async function open(page: Page) {
  await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("tab", { name: "Skills", exact: true }).click()
  await page.getByRole("button", { name: "More actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Manage skill modes" }).click()
  const panel = page.locator('[data-component="web-skills-manager"]')
  await expect(panel).toBeVisible()
  await expect(panel.locator("[data-skill-name]").first()).toBeVisible()
  return panel
}

test("Skill mode cycles persist in the exact project and refresh slash commands without a reload", async ({ page }) => {
  const { state } = await setup(page)
  const panel = await open(page)
  const row = panel.locator('[data-skill-name="mode-audit"]')
  const reads = state.reads
  for (const mode of ["name-only", "user-only", "off"] as const) {
    await row.click()
    await expect(row).toHaveAttribute("data-mode", mode)
    await expect(row).toHaveAttribute("aria-busy", "false")
  }
  expect(state.patches.map((patch) => patch.mode)).toEqual(["name-only", "user-only", "off"])
  expect(state.patches.every((patch) => patch.directory === fixture.directory)).toBe(true)
  expect(state.reads).toBeGreaterThanOrEqual(reads + 3)
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/mode-audit")
  await expect(page.locator('[data-slash-id="custom.mode-audit"]')).toHaveCount(0)
  await page.keyboard.press("Escape")
  await open(page)
  await expect(row).toHaveAttribute("data-mode", "off")
  await row.click()
  await expect(row).toHaveAttribute("data-mode", "on")
  await expect(row).toHaveAttribute("aria-busy", "false")
  await page.keyboard.press("Escape")
  await editor.fill("/mode-audit")
  await expect(page.locator('[data-slash-id="custom.mode-audit"]')).toBeVisible()
})

test("Rapid Skill changes are serialized and search remains usable while saving", async ({ page }) => {
  const { state, gate } = await setup(page, { delayed: true })
  const panel = await open(page)
  const row = panel.locator('[data-skill-name="mode-audit"]')
  await row.click()
  await row.click()
  await row.click()
  await expect(row).toHaveAttribute("data-mode", "off")
  await expect.poll(() => state.patches.length).toBe(1)
  await panel.getByRole("textbox").fill("other")
  await expect(panel.locator("[data-skill-name]")).toHaveCount(1)
  gate.resolve()
  await expect.poll(() => state.patches.length).toBe(3)
  await panel.getByRole("textbox").fill("")
  await expect(row).toHaveAttribute("aria-busy", "false")
  expect(state.patches.map((patch) => patch.mode)).toEqual(["name-only", "user-only", "off"])
})

test("Skill failure restores confirmed mode and later saves recover", async ({ page }) => {
  const { state } = await setup(page, { fail: true })
  const panel = await open(page)
  const row = panel.locator('[data-skill-name="mode-audit"]')
  await row.click()
  await expect(panel.getByRole("alert")).toBeVisible()
  await expect(row).toHaveAttribute("data-mode", "on")
  await expect(row).toHaveAttribute("aria-busy", "false")
  state.fail = false
  await row.click()
  await expect(row).toHaveAttribute("data-mode", "name-only")
  await expect(row).toHaveAttribute("aria-busy", "false")
  await expect(panel.getByRole("alert")).toHaveCount(0)
})

test("Skill mode displays backend frontmatter restrictions instead of the requested mode", async ({ page }) => {
  await setup(page, { restricted: true })
  const panel = await open(page)
  const row = panel.locator('[data-skill-name="mode-audit"]')
  await row.click()
  await expect(row).toHaveAttribute("data-mode", "off")
  await expect(row).toHaveAttribute("aria-busy", "false")
  await row.click()
  await expect(row).toHaveAttribute("aria-busy", "false")
  await expect(row).toHaveAttribute("data-mode", "user-only")
})

test("Skill source search, token sort and long-list keyboard navigation preserve selection", async ({ page }) => {
  await setup(page, { many: true })
  const panel = await open(page)
  await expect(panel.locator("[data-skill-name]")).toHaveCount(45)
  await panel.getByRole("textbox").fill("project")
  await expect(panel.locator("[data-skill-name]")).toHaveCount(45)
  await panel.getByRole("textbox").fill("missing")
  await expect(panel).toContainText("No matching skills")
  await panel.getByRole("textbox").press("Enter")
  await panel.getByRole("textbox").fill("")
  const first = panel.locator('[data-skill-name="skill-00"]')
  await first.focus()
  await first.press("t")
  await expect(panel.locator("[data-skill-name]").first()).toHaveAttribute("data-skill-name", "skill-44")
  await expect(first).toHaveAttribute("data-selected", "true")
  await first.press("ArrowUp")
  await expect(panel.locator('[data-skill-name="skill-01"]')).toBeFocused()
  await page.keyboard.press("/")
  await expect(panel.getByRole("textbox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(panel).toBeVisible()
  await expect(panel.locator('[data-skill-name="skill-01"]')).toBeFocused()
})

test("Closing Skills cancels queued mode writes without retargeting the active write", async ({ page }) => {
  const { state, gate, applied } = await setup(page, { delayed: true })
  const panel = await open(page)
  const row = panel.locator('[data-skill-name="mode-audit"]')
  await row.click()
  await row.click()
  await expect.poll(() => state.patches.length).toBe(1)
  const aborted = page.waitForEvent("requestfailed", {
    predicate: (request) => new URL(request.url()).pathname === "/api/skill/mode",
  })
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  expect((await aborted).failure()?.errorText).toContain("ERR_ABORTED")
  gate.resolve()
  await applied
  await open(page)
  await expect(row).toHaveAttribute("data-mode", "name-only")
  expect(state.patches).toEqual([{ name: "mode-audit", mode: "name-only", directory: fixture.directory }])
})

for (const action of ["Enter", "Send"] as const) {
  for (const draft of [false, true]) {
    test(`/skills through ${action} opens the existing manager without a model or message${draft ? " in a fresh draft" : " in a busy session"}`, async ({
      page,
    }) => {
      const { state } = await setup(page, { noModel: true, busy: !draft })
      const editor = page.locator('[data-component="prompt-input"]')
      if (draft) {
        await editor.fill("/clear")
        await editor.press("Enter")
        await expect(page).toHaveURL(/\/new-session\?draftId=/)
      }
      await editor.fill("/skills")
      await expect(page.locator('[data-slash-id="web.skills"]')).toHaveCount(1)
      await expect(page.locator('[data-slash-id="custom.skills"]')).toHaveCount(0)
      if (action === "Enter") await editor.press("Enter")
      if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
      const panel = page.locator('[data-component="web-skills-manager"]')
      await expect(panel).toBeVisible()
      await expect(panel).toContainText(fixture.directory)
      const row = panel.locator('[data-skill-name="mode-audit"]')
      await row.click()
      await expect(row).toHaveAttribute("data-mode", "name-only")
      await expect(row).toHaveAttribute("aria-busy", "false")
      expect(state.patches).toEqual([{ name: "mode-audit", mode: "name-only", directory: fixture.directory }])
      expect(state.directories).toEqual([fixture.directory])
      expect(state.admissions).toEqual([])
      await page.keyboard.press("Escape")
      await expect(panel).toHaveCount(0)
      await expect(editor).toHaveText("")
      if (draft) await expect(page).toHaveURL(/\/new-session\?draftId=/)
    })
  }
}
