import { createResource, createSignal, Show, For } from "solid-js"
import type { StorageReport, StorageManagement } from "@/storage-management"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"

export function SettingsStorage() {
  const platform = usePlatform()
  const language = useLanguage()
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [report, setReport] = createSignal<StorageReport>()
  const l = (zh: string, en: string) => language.locale().startsWith("zh") ? zh : en
  const bytes = (value: number) => value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GB` : `${(value / 1024 ** 2).toFixed(1)} MB`
  const manage = async (action: Parameters<StorageManagement>[0]) => {
    if (busy() || !platform.storageManagement) return
    setBusy(true)
    setError("")
    try { setReport(await platform.storageManagement(action)) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  const areaName = (id: string) => ({
    library: l("资料与历史版本", "Library and versions"), workbench: l("工作流与工作经验", "Workflows and experience"),
    sessions: l("会话数据库及其他数据文件", "Session database and data files"), history: l("会话历史文件", "Session history files"),
    logs: l("后端日志", "Server logs"), "desktop-logs": l("桌面日志", "Desktop logs"), cache: l("界面缓存", "UI cache"), "code-cache": l("界面代码缓存", "UI code cache"),
  })[id] ?? id
  const [storage, { mutate }] = createResource(async () => {
    try {
      return await platform.materialsStorage?.("status")
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    }
  })
  const status = () => (storage.state === "ready" || storage.state === "refreshing" ? storage.latest : undefined)
  const change = async (action: "choose" | "cancel") => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      mutate(await platform.materialsStorage?.(action, language.t("settings.storage.pick")))
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }
  return <>
    <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">{language.t("settings.storage.title")}</h2></div>
    <div class="settings-v2-tab-body">
      <section class="settings-v2-section">
        <h3 class="settings-v2-section-title">{language.t("settings.storage.materials")}</h3>
        <p class="settings-storage-scope">{language.t("settings.storage.scope")}</p>
        <SettingsListV2>
          <SettingsRowV2 title={language.t("settings.storage.current")}
            description={<span class="settings-storage-path">{storage.loading ? language.t("common.loading") + "…" : status()?.directory}</span>}>
            <ButtonV2 variant="neutral" size="normal" data-action="settings-migrate-materials"
              disabled={busy() || storage.loading || !!status()?.pending} onClick={() => void change("choose")}>
              {language.t("settings.storage.choose")}
            </ButtonV2>
          </SettingsRowV2>
          <Show when={status()?.pending}>{(path) =>
            <SettingsRowV2 title={language.t("settings.storage.scheduled")} description={<span class="settings-storage-path">{path()}</span>}>
              <ButtonV2 variant="neutral" size="normal" disabled={busy()} onClick={() => void change("cancel")}>{language.t("common.cancel")}</ButtonV2>
            </SettingsRowV2>
          }</Show>
        </SettingsListV2>
        <p class="settings-storage-hint">{language.t("settings.storage.timing")}</p>
        <Show when={error() || status()?.error}>{message => <p role="alert" class="settings-storage-error">{message()}</p>}</Show>
      </section>
      <Show when={platform.storageManagement}>
        <section class="settings-v2-section">
          <h3 class="settings-v2-section-title">{l("空间占用", "Storage usage")}</h3>
          <p class="settings-storage-scope">{l("查看本机 Stodex 数据，不包含项目目录中的源码和产物。扫描不删除文件。", "Inspect local Stodex data. Project source and outputs are excluded. Scanning does not remove files.")}</p>
          <ButtonV2 disabled={busy()} onClick={() => void manage("scan")}>{busy() ? language.t("common.loading") : l("扫描并刷新", "Scan and refresh")}</ButtonV2>
          <Show when={report()}>{value => <>
            <SettingsListV2><For each={value().areas}>{area => <SettingsRowV2 title={areaName(area.id)} description={<span class="settings-storage-path">{area.path}</span>}>
              <span>{bytes(area.bytes)} · {area.files} {l("个文件", "files")}</span>
            </SettingsRowV2>}</For></SettingsListV2>
            <p>{l("可清理的旧日志", "Removable old logs")}: {bytes(value().areas.reduce((sum, area) => sum + area.cleanableBytes, 0))}</p>
            <ButtonV2 disabled={busy() || !value().areas.some(area => area.cleanableBytes)} onClick={() => void manage("clean-logs")}>{l("清理超过 7 天的日志…", "Clean logs older than 7 days…")}</ButtonV2>
            <p class="settings-storage-hint">{l("缓存、资料和会话不自动清理。", "Caches, library and sessions are not cleaned automatically.")}</p>
            <Show when={value().deletedBytes !== undefined}><p role="status">{l("本次已释放", "Freed")}: {bytes(value().deletedBytes!)}</p></Show>
            <details><summary>{l("占用最大的 30 个文件", "30 largest files")}</summary><SettingsListV2>
              <For each={value().largest}>{file => <SettingsRowV2 title={file.path.split(/[\\/]/).pop() ?? file.path} description={<span class="settings-storage-path">{file.path}</span>}><span>{bytes(file.bytes)}</span></SettingsRowV2>}</For>
            </SettingsListV2></details>
            <For each={value().errors}>{message => <p role="alert">{message}</p>}</For>
          </>}</Show>
        </section>
        <section class="settings-v2-section">
          <h3 class="settings-v2-section-title">{l("资料备份与恢复", "Library backup and restore")}</h3>
          <p class="settings-storage-scope">{l("包括资料空间、历史版本、工作流和工作经验。不包含会话、项目源码、模型密钥及缓存。下次启动前执行并逐文件核对内容。恢复时保留原资料。", "Includes the library, versions, workflows and experience. Excludes sessions, project source, credentials and caches. Runs before the next startup with per-file verification. Restore retains the original data.")}</p>
          <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
            <ButtonV2 disabled={busy() || !!report()?.backup} onClick={() => void manage("backup")}>{l("备份资料…", "Back up materials…")}</ButtonV2>
            <ButtonV2 disabled={busy() || !!report()?.backup} onClick={() => void manage("restore")}>{l("从备份恢复…", "Restore backup…")}</ButtonV2>
            <Show when={report()?.backup}><ButtonV2 disabled={busy()} onClick={() => void manage("cancel-backup")}>{l("取消待执行操作", "Cancel pending operation")}</ButtonV2></Show>
          </div>
          <Show when={report()?.backup}>{pending => <p role="status">{l("下次启动", "Next startup")}: {pending().action === "backup" ? l("备份", "Back up") : l("恢复", "Restore")} · {pending().path}</p>}</Show>
          <Show when={report()?.message}>{message => <p role="status">{message()}</p>}</Show>
        </section>
      </Show>
    </div>
  </>
}
