import { test, expect } from "@playwright/test"
import { base64Encode, checksum } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { fixture } from "./session-timeline-stress.fixture"
import { installStressSessionTabs, stressSessionHref } from "./timeline-test-helpers"

const cases = [
  {
    locale: "en",
    count: 1,
    files: "1 File Changed",
    changes: "1 Change",
    queued: "1 queued message",
    reverted: "1 rolled back message",
  },
  {
    locale: "ru",
    count: 21,
    files: "21 файл изменён",
    changes: "21 Изменение",
    queued: "21 сообщение в очереди",
    reverted: "21 сообщение возвращено",
  },
  {
    locale: "ru",
    count: 2,
    files: "2 файла изменено",
    changes: "2 Изменения",
    queued: "2 сообщения в очереди",
    reverted: "2 сообщения возвращены",
  },
  {
    locale: "uk",
    count: 22,
    files: "Змінено 22 файли",
    changes: "22 Зміни",
    queued: "22 повідомлення в черзі",
    reverted: "22 скасовані повідомлення",
  },
  {
    locale: "pl",
    count: 5,
    files: "Zmieniono 5 plików",
    changes: "5 Zmian",
    queued: "5 wiadomości w kolejce",
    reverted: "5 cofniętych wiadomości",
  },
  {
    locale: "bs",
    count: 2,
    files: "Izmijenjene 2 datoteke",
    changes: "2 Izmjene",
    queued: "2 poruke na čekanju",
    reverted: "2 vraćene poruke",
  },
  {
    locale: "ar",
    count: 2,
    files: "تم تغيير 2 ملفين",
    changes: "2 تغييران",
    queued: "2 رسالتان في الانتظار",
    reverted: "2 رسالتان تم التراجع عنهما",
  },
  {
    locale: "ar",
    count: 11,
    files: "تم تغيير 11 ملفًا",
    changes: "11 تغييرًا",
    queued: "11 رسالة في الانتظار",
    reverted: "11 رسالة تم التراجع عنها",
  },
]

for (const value of cases) {
  for (const mode of [
    { mobile: true, modern: false },
    { mobile: true, modern: true },
    { mobile: false, modern: false },
    { mobile: false, modern: true },
  ]) {
    test(`app count labels ${mode.modern ? "new " : ""}${mode.mobile ? "mobile" : "desktop"} ${value.locale}-${value.count}`, async ({
      page,
    }) => {
      const mobile = mode.mobile
      if (mobile) await page.setViewportSize({ width: 390, height: 844 })
      const server = `http://127.0.0.1:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
      const workspace = `${server}\u0000${fixture.directory}`
      const storage = [workspace, fixture.directory].map(
        (key) =>
          `opencode.workspace.${key.slice(0, 12).replace(/[^a-zA-Z0-9._-]/g, "-")}.${checksum(key)}.dat:workspace:followup`,
      )
      await page.addInitScript(
        ({ value, server, storage, sessionID, directory, modern }) => {
          localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale: value.locale }))
          localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: modern } }))
          for (const key of ["opencode.global.dat:layout", `opencode.global.dat:${server}\u0000layout`]) {
            localStorage.setItem(key, JSON.stringify({ fileTree: { opened: true, width: 280, tab: "changes" } }))
          }
          const followup = JSON.stringify({
            items: {
              [sessionID]: Array.from({ length: value.count }, (_, index) => ({
                id: `queued_${index}`,
                sessionID,
                sessionDirectory: directory,
                prompt: [{ type: "text", content: `Queued message ${index}`, start: 0, end: 16 }],
                context: [],
                agent: "build",
                model: { providerID: "opencode", modelID: "claude-opus-4-6" },
              })),
            },
            paused: { [sessionID]: true },
            failed: {},
            edit: {},
          })
          for (const key of storage) localStorage.setItem(key, followup)
        },
        { value, server, storage, sessionID: fixture.sourceID, directory: fixture.directory, modern: mode.modern },
      )
      const user = fixture.messages[fixture.sourceID].find((message) => message.info.role === "user")!
      const messages = Array.from({ length: value.count + 1 }, (_, index) => ({
        info: { ...user.info, id: `msg_count_${String(index).padStart(3, "0")}` },
        parts: [
          {
            ...user.parts[0],
            id: `prt_count_${index}`,
            messageID: `msg_count_${String(index).padStart(3, "0")}`,
            text: `User message ${index}`,
          },
        ],
      }))
      const diffs = Array.from({ length: value.count }, (_, index) => ({
        file: `src/count-${index}.ts`,
        additions: 1,
        deletions: 0,
        status: "added",
        patch: `diff --git a/src/count-${index}.ts b/src/count-${index}.ts\n--- /dev/null\n+++ b/src/count-${index}.ts\n@@ -0,0 +1 @@\n+export const count = ${index}\n`,
      }))
      await mockOpenCodeServer(page, {
        sessions: fixture.sessions.map((session) =>
          session.id === fixture.sourceID ? { ...session, revert: { messageID: messages[1]!.info.id } } : session,
        ),
        provider: fixture.provider,
        directory: fixture.directory,
        project: fixture.project,
        pageMessages: () => ({ items: messages }),
        vcsDiff: diffs,
      })
      await installStressSessionTabs(page, { sessionIDs: [fixture.sourceID] })
      await page.goto(stressSessionHref(fixture.sourceID))
      if (mobile) {
        const changes = page.locator('[data-slot="tabs-trigger"][data-value="changes"]')
        await changes.click()
        await expect(changes).toHaveText(value.files)
        return
      }
      if (!mode.modern)
        await expect(
          page.locator('[data-scope="filetree"] [data-slot="tabs-trigger"][data-value="changes"]'),
        ).toHaveText(value.changes)
      await expect(page.locator('[data-component="session-followup-dock"] [role="button"] > span').first()).toHaveText(
        value.queued,
      )
      await expect(page.locator('[data-component="session-revert-dock"] [role="button"] > span').first()).toHaveText(
        value.reverted,
      )
      if (mode.modern || value.locale !== "ru" || value.count !== 2) return
      const queued = page.locator('[data-component="session-followup-dock"]')
      await queued.getByRole("button", { name: "Редактировать", exact: true }).first().click()
      await expect(queued.locator('[role="button"] > span').first()).toHaveText("1 сообщение в очереди")
      await page.keyboard.press("Control+,")
      await page.locator('[data-action="settings-language"]').click()
      await page.getByRole("option", { name: "English", exact: true }).click()
      await page.keyboard.press("Escape")
      await expect(queued.locator('[role="button"] > span').first()).toHaveText("1 queued message")
      await expect(page.locator('[data-component="session-revert-dock"] [role="button"] > span').first()).toHaveText(
        "2 rolled back messages",
      )
    })
  }
}

for (const value of [
  { locale: "en", count: 0, expected: "No active sessions will be archived." },
  { locale: "ru", count: 21, expected: "21 сессия будет архивирована." },
  { locale: "pl", count: 5, expected: "5 sesji zostanie zarchiwizowanych." },
  { locale: "ar", count: 2, expected: "ستتم أرشفة 2 جلستين." },
]) {
  test(`workspace archive count ${value.locale}-${value.count}`, async ({ page }) => {
    const { dict } = await import(`../../../src/i18n/${value.locale}.ts`)
    const sandbox = `${fixture.directory}-count-worktree`
    const server = `http://127.0.0.1:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
    await page.addInitScript(
      ({ locale, server }) => {
        localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale }))
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
        for (const key of ["opencode.global.dat:layout", `opencode.global.dat:${server}\u0000layout`]) {
          localStorage.setItem(key, JSON.stringify({ sidebar: { opened: true, workspacesDefault: true } }))
        }
      },
      { locale: value.locale, server },
    )
    const sessions = Array.from({ length: value.count + 1 }, (_, index) => ({
      ...fixture.sessions[0]!,
      id: `ses_archive_count_${index}`,
      directory: sandbox,
      time: { ...fixture.sessions[0]!.time, ...(index === value.count ? { archived: 1700000000001 } : {}) },
    }))
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: { ...fixture.project, sandboxes: [sandbox] },
      pageMessages: () => ({ items: fixture.messages[fixture.sourceID].slice(0, 2) }),
    })
    await page.route("**/session?**", async (route) => {
      const url = new URL(route.request().url())
      if (url.searchParams.get("directory") !== sandbox) return route.fallback()
      expect(route.request().method()).toBe("GET")
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(sessions) })
    })
    const mutations: string[] = []
    await page.route("**/experimental/worktree/reset**", async (route) => {
      mutations.push(route.request().method())
      await route.fulfill({ contentType: "application/json", body: "true" })
    })
    await installStressSessionTabs(page, { sessionIDs: [fixture.sourceID] })
    await page.goto(stressSessionHref(fixture.sourceID))
    const workspace = page.locator(
      `[data-component="workspace-item"][data-workspace="${base64Encode(sandbox)}"]:visible`,
    )
    await workspace.hover()
    await workspace.locator('[data-action="workspace-menu"]').click()
    await page.getByRole("menuitem", { name: dict["common.reset"], exact: true }).click()
    await expect(page.getByRole("dialog")).toContainText(value.expected)
    await page.keyboard.press("Escape")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    expect(mutations).toEqual([])
  })
}
