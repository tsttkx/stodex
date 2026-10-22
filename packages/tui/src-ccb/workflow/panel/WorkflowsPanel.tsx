import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  Ansi,
  Box,
  color,
  Dialog,
  Text,
  ModalContext,
  stringWidth,
  useAnimationFrame,
  useInput,
  useTerminalSize,
  useTheme,
  wrapText,
} from "@anthropic/ink"
import type { LocalJSXCommandOnDone } from "../../../src-claude/types/command-result.js"
import type { AgentProgress, RunProgress } from "../progress/store.js"
import { filterActiveRuns, filterAgentsByPhase, mergePhases } from "./selectors.js"
import { agentVisual, PHASE_MARK } from "./status.js"
import { WorkflowNavigationContext } from "./navigation.js"
import { useSelectionWindow } from "./useSelectionWindow.js"
import { agentTiming } from "./timing.js"
import { SaveWorkflowDialog, type WorkflowSaveAdapter, type WorkflowSaveDraft } from "./SaveWorkflowDialog.js"
import type { CliHighlight } from "../../utils/cliHighlight.js"
import { safeParseJSON } from "../../utils/json.js"
import { useSettings } from "../../../src-claude/stodex/ui-settings.js"
import { formatTokens } from "../../../src-claude/utils/format.js"

export type WorkflowPanelAdapter = {
  runs: RunProgress[]
  startAtList?: boolean
  onListOpenChange?: (open: boolean) => void
  activeRunId?: string
  retainedRunId?: string
  activeAgentSessionId?: string
  load?: () => Promise<void>
  kill?: (runId: string) => void | Promise<void>
  killAgent?: (runId: string, agentId: number, sessionId?: string) => boolean | Promise<boolean>
  restartAgent?: (runId: string, agentId: number, sessionId?: string) => void | Promise<void>
  pause?: (run: RunProgress) => void | Promise<void>
  relaunch?: (runId: string, mode: "resume" | "rerun") => Promise<string>
  onWorkflowOpen?: (run: RunProgress) => void
  onViewingRunChange?: (runId?: string) => void
  loadHistory?: () => Promise<void>
  onAgentOpen?: (run: RunProgress, agent: AgentProgress) => void
  onBack?: () => void
  save?: WorkflowSaveAdapter
  onSaveOpenChange?: (open: boolean) => void
}
export function clampSelected(selected: number, length: number) {
  return length === 0 || !Number.isFinite(selected) ? 0 : Math.max(0, Math.min(length - 1, Math.trunc(selected)))
}
export function isRunTerminatedTransition(
  previous: Pick<RunProgress, "runId" | "status"> | null,
  current: Pick<RunProgress, "runId" | "status"> | null,
) {
  return Boolean(
    previous &&
      current &&
      previous.runId === current.runId &&
      previous.status === "running" &&
      ["completed", "failed", "killed"].includes(current.status),
  )
}

// Official npm screenshots: phases → agents → Prompt/Activity/Outcome → expanded
// details. Stodex provides the data; navigating never switches the host session.
export function WorkflowsPanel({
  onDone,
  adapter,
  availableRows,
}: {
  onDone: LocalJSXCommandOnDone
  adapter: WorkflowPanelAdapter
  availableRows?: number
}) {
  const terminal = useTerminalSize()
  const modal = useContext(ModalContext)
  const navigation = useContext(WorkflowNavigationContext)
  const saved = useRef(navigation?.current).current
  const sourceRuns = adapter.runs
  const activeRunIDs = new Set(filterActiveRuns(sourceRuns).map((item) => item.runId))
  const [history, setHistory] = useState(saved?.history ?? false)
  const [runID, setRunID] = useState(saved?.activeRunId ?? adapter?.activeRunId)
  const [view, setView] = useState<"list" | "phases" | "agents" | "detail">(
    saved?.view ?? (adapter?.startAtList ? "list" : "phases"),
  )
  const runs = sourceRuns.filter((item) => history
    ? !activeRunIDs.has(item.runId)
    : activeRunIDs.has(item.runId) || (view !== "list" && (item.runId === adapter?.retainedRunId || item.runId === runID)))
  const run = runs.find((item) => item.runId === runID) ?? runs[0]
  const active = !!run && activeRunIDs.has(run.runId)
  const canRelaunch = !!run && !active && run.kind !== "static" && !!adapter.relaunch
  const [phaseIndex, setPhaseIndex] = useState(saved?.selectedPhaseIndex ?? 0)
  const [agentIndex, setAgentIndex] = useState(saved?.selectedAgentIndex ?? 0)
  const [expanded, setExpanded] = useState(saved?.expanded ?? false)
  const [theme] = useTheme()
  const settings = useSettings()
  const [highlight, setHighlight] = useState<CliHighlight | null>(null)
  useEffect(() => {
    if (!expanded || settings.syntaxHighlightingDisabled) return
    let cancelled = false
    void (async () => {
      const { getCliHighlightPromise } = await import("../../utils/cliHighlight.js")
      const value = await getCliHighlightPromise()
      if (!cancelled) setHighlight(value)
    })()
    return () => { cancelled = true }
  }, [expanded, settings.syntaxHighlightingDisabled])
  const [scroll, setScroll] = useState(saved?.scroll ?? 0)
  const [filter, setFilter] = useState<"all" | "running" | "completed" | "failed" | "stopped">(saved?.filter ?? "all")
  const [saveDraft, setSaveDraft] = useState(saved?.save)
  const changeSave = (draft?: WorkflowSaveDraft) => {
    setSaveDraft(draft)
    if (navigation?.current) navigation.current.save = draft
    adapter?.onSaveOpenChange?.(Boolean(draft))
  }
  useLayoutEffect(() => {
    if (!run || runID === run.runId) return
    setRunID(run.runId)
    if (!runID || view === "list") return
    setView("phases")
    setPhaseIndex(0)
    setAgentIndex(0)
    setExpanded(false)
    setScroll(0)
    setFilter("all")
  }, [run?.runId, runID, view])
  const controlling = useRef(false)
  const [confirmation, setConfirmation] = useState<{ run: RunProgress; agent?: AgentProgress }>()
  const loaded = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    adapter?.onViewingRunChange?.(view === "list" ? undefined : run?.runId)
  }, [adapter?.onViewingRunChange, run?.runId, view])
  useLayoutEffect(() => {
    adapter?.onListOpenChange?.(view === "list")
  }, [adapter?.onListOpenChange, view])
  useEffect(() => {
    if (!history) return
    void adapter?.loadHistory?.().catch((error) => {
      if (mounted.current) done.current(`Workflow history failed: ${String(error)}`)
    })
  }, [history, adapter?.loadHistory])
  useEffect(() => {
    if (loaded.current) return
    loaded.current = true
    void adapter.load?.().catch((error) => {
      if (mounted.current) done.current(`Workflow refresh failed: ${String(error)}`)
    })
  }, [adapter])
  const requested = useRef(saved?.requestedRunId ?? adapter?.activeRunId)
  useEffect(() => {
    if (!adapter?.activeRunId || requested.current === adapter.activeRunId) return
    requested.current = adapter.activeRunId
    setRunID(adapter.activeRunId)
    setPhaseIndex(0)
    setAgentIndex(0)
    setView("phases")
    setExpanded(false)
    setScroll(0)
  }, [adapter?.activeRunId])
  const phases = useMemo(() => {
    if (!run) return []
    const value = mergePhases(run)
    return value.length && run.agents.every((agent) => agent.phase)
      ? value
      : [
          {
            title: "All",
            status: "running" as const,
            done: run.agents.filter((agent) => agent.status === "done").length,
            total: run.agents.length,
          },
          ...value,
        ]
  }, [run])
  const selectedPhase = clampSelected(phaseIndex, phases.length)
  const phase = phases[selectedPhase]
  const phaseName = phase ? (run?.phaseNames?.[phase.title] ?? phase.title) : "All"
  const phaseAgents = run ? filterAgentsByPhase(run.agents, phase?.title) : []
  const agents = phaseAgents.filter(
    (item) =>
      filter === "all" ||
      (filter === "running"
        ? item.status !== "done"
        : filter === "completed"
          ? item.resultKind === "ok"
          : filter === "stopped"
            ? item.resultKind === "stopped"
            : item.status === "done" && item.resultKind !== "ok" && item.resultKind !== "stopped"),
  )
  const selectedAgent = clampSelected(agentIndex, agents.length)
  const agent = agents[selectedAgent]
  const opened = useRef("")
  useEffect(() => {
    if (view !== "detail" || !run || !agent) return
    const key = `${run.runId}:${agent.id}:${agent.sessionId ?? ""}`
    if (opened.current === key) return
    opened.current = key
    adapter?.onAgentOpen?.(run, agent)
  }, [view, run, agent, adapter])
  useLayoutEffect(() => {
    if (navigation)
      navigation.current = {
        activeRunId: run?.runId ?? null,
        selectedPhaseIndex: selectedPhase,
        selectedAgentIndex: selectedAgent,
        focusColumn: view === "phases" ? "phases" : "agents",
        requestedRunId: requested.current,
        requestedAgentSessionId: agent?.sessionId,
        view,
        expanded,
        history,
        scroll,
        filter,
        save: saveDraft,
        pendingLaunch: navigation.current?.pendingLaunch,
      }
  })
  const [clockRef] = useAnimationFrame(1000)
  const width = Math.max(24, modal?.columns ?? terminal.columns - 4)
  const height = Math.max(8, availableRows ?? modal?.rows ?? terminal.rows - 2)
  const frameWidth = width - 2
  const bodyRows = Math.max(1, height - 7 - (run?.waiting ? 1 : 0))
  const sidebarTitle = view === "detail" ? `${phaseName} · ${agents.length} agents` : "Phases"
  const sidebarWidth = Math.min(
    frameWidth - 10,
    Math.max(16, Math.floor(frameWidth * 0.35)),
    Math.max(
      stringWidth(sidebarTitle) + 3,
      ...(view === "detail"
        ? agents.map((item) => stringWidth(agentLabel(item)) + 7)
        : phases.map((item, index) =>
            stringWidth(`${index + 1} ${run?.phaseNames?.[item.title] ?? item.title} ${item.done}/${item.total}`) + 5,
          )),
    ),
  )
  const rightWidth = frameWidth - sidebarWidth - 2
  const agentLabelWidth = Math.min(
    rightWidth - 5,
    Math.max(0, ...agents.map((item) => stringWidth(agentLabel(item)))),
  )
  const sidebarWindow = useSelectionWindow(
    view === "detail" ? selectedAgent : selectedPhase,
    view === "detail" ? agents.length : phases.length,
    bodyRows,
  )
  const agentsWindow = useSelectionWindow(selectedAgent, agents.length, bodyRows)
  const runWindow = useSelectionWindow(Math.max(0, runs.indexOf(run!)), runs.length, Math.max(1, height - 10))
  const detailLayout = useRef({ key: "", lines: new Map<string, string[]>() })
  const detailLines = useMemo(() => {
    if (view !== "detail" || !agent) return []
    const prompt = (agent.prompt ?? (agent.loading ? "Loading prompt…" : "No prompt available.")).replace(/\r\n?/g, "\n")
    const promptLines = prompt.split("\n")
    const key = `${run?.runId}:${agent.id}:${rightWidth}:${theme}`
    if (detailLayout.current.key !== key) detailLayout.current = { key, lines: new Map() }
    const lines = new Map<string, string[]>()
    // Wrap through Ink and retain only the current agent's blocks. Indent every
    // visual continuation so long CJK output stays inside its tool/result column.
    const wrap = (text: string, indent = 2) => {
      const key = `${indent}\0${text}`
      const wrapped = detailLayout.current.lines.get(key) ?? wrapText(
        text.replace(/\r\n?/g, "\n").replace(/\t/g, "  "), Math.max(1, rightWidth - 2 - indent), "wrap",
      ).split("\n").map((line) => `${" ".repeat(indent)}${line}`)
      if (expanded) lines.set(key, wrapped)
      return wrapped
    }
    const outcomeText = agent.error ?? agent.outcome ?? (agent.status === "running" ? "Still running…" : agent.loading ? "Loading outcome…" : agent.status === "paused" ? "Paused" : "No outcome available.")
    const json = expanded && !agent.error ? safeParseJSON(outcomeText.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1"), false) : null
    const outcome = json && typeof json === "object" ? JSON.stringify(json, null, 2) : outcomeText.replace(/\r\n?/g, "\n")
    const coloredOutcome = json && highlight && !settings.syntaxHighlightingDisabled ? highlight.highlight(outcome, {
      language: "json", ignoreIllegals: true,
      theme: { attr: color("permission", theme), string: color("success", theme), number: color("warning", theme), literal: color("permission", theme) },
    }) : agent.error ? color("error", theme)(outcome) : outcome
    const activity = agent.activity ?? []
    const content = [
      `Prompt · ${promptLines.length} ${promptLines.length === 1 ? "line" : "lines"}${expanded ? "" : " · ↵ expand"}`,
      ...(expanded
        ? wrap(prompt)
        : [
            ...promptLines.slice(0, 2).map((line) => wrapText(`  ${line}`, rightWidth - 2, "truncate-end")),
            ...(promptLines.length > 2 ? [`  … ${promptLines.length - 2} more lines`] : []),
          ]),
      "",
      `Activity${expanded ? ` · ${activity.length > 3 ? `last 3 of ${activity.length}` : activity.length} tool calls` : " · ↵ expand"}`,
      ...(activity.length
        ? activity.slice(expanded ? -3 : -4).flatMap((item, index) => {
            const marker = color(item.status === "completed" ? "success" : item.status === "failed" || item.status === "error" ? "error" : "subtle", theme)("•")
            const label = wrapText(`  ${marker} ${item.label}${expanded ? "" : ` · ${item.status}`}`, rightWidth - 2, "truncate-end")
            if (!expanded) return [label]
            const input = typeof item.input === "string" ? item.input : Object.entries(item.input ?? {}).map(
              ([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`,
            ).join("\n")
            const output = item.output ? wrap(item.output, 6) : []
            return [
              ...(index ? [""] : []), label,
              ...(input ? wrap(input, 4) : []),
              ...output.slice(0, 8).map((line, index) => index === 0 ? `    └ ${line.slice(6)}` : line),
              ...(output.length > 8 ? [`      … ${output.length - 8} more lines`] : []),
            ]
          })
        : ["  No tool calls yet."]),
      "",
      `Outcome${expanded && (agent.error || agent.outcome) ? ` · ${outcome.split("\n").length} lines` : ""}`,
      ...(expanded ? wrap(coloredOutcome) : wrap(outcome)),
    ]
    if (expanded) detailLayout.current.lines = lines
    return content
  }, [
    view,
    run?.runId,
    agent?.id,
    agent?.prompt,
    agent?.activity,
    agent?.outcome,
    agent?.error,
    agent?.status,
    agent?.loading,
    expanded,
    rightWidth,
    theme,
    highlight,
    settings.syntaxHighlightingDisabled,
  ])
  const timing = agentTiming(agent?.timing, Date.now())
  const contentLines = agent ? [
    `${color(agentColor(agent), theme)(agentGlyph(agent))} ${agent.status === "running" ? "Running" : agent.status === "paused" ? "Paused" : agent.resultKind === "dead" ? "Failed" : agent.resultKind === "stopped" ? "Stopped" : "Completed"}${agent.role ? ` · ${agent.role}${agent.attempt ? ` #${agent.attempt}` : ""}` : ""}${agent.model ? ` · ${agent.model}` : ""}`,
    ...(agent.scope ? [`Scope · ${agent.scope}`] : []),
    ...(agent.taskStatus ? [`Task · ${agent.taskStatus.replaceAll("_", " ")}`] : []),
    ...(agent.outcomeLabel ? [`Acceptance · ${agent.outcomeLabel}`] : []),
    ...(agent.acceptanceReason ? [`Reason · ${agent.acceptanceReason}`] : []),
    `${tokens(agent.tokenCount)} tok · ${agent.toolCount ?? 0} tool calls${agent.updatedAt ? ` · idle ${duration((agent.finishedAt ?? Date.now()) - agent.updatedAt)}` : ""}`,
    ...(agent.currentActivity ? [`Current · ${agent.currentActivity.label}${agent.currentActivity.retryAt !== undefined ? ` · retry in ${duration(Math.max(0, agent.currentActivity.retryAt - Date.now()))}` : ""}`] : []),
    ...(timing && (timing.startup !== undefined || timing.run !== undefined) ? [
      [timing.startup === undefined ? undefined : `Startup ${duration(timing.startup)}`,
        timing.run === undefined ? undefined : `Run ${duration(timing.run)}`,
        timing.tools ? `Tools active ${duration(timing.tools)}` : undefined,
      ].filter(Boolean).join(" · "),
    ] : []),
    "", ...detailLines,
  ] : []
  const detailRows = bodyRows
  const top = Math.min(scroll, Math.max(0, contentLines.length - detailRows))
  const back = () => {
    if (expanded) {
      setExpanded(false)
      setScroll(0)
      return
    }
    if (view === "detail") {
      setView("agents")
      return
    }
    if (view === "agents") {
      setView("phases")
      return
    }
    if (view === "phases" && adapter?.startAtList) {
      setView("list")
      return
    }
    if (adapter?.onBack) adapter.onBack()
    else onDone()
  }
  const enter = (forward: boolean) => {
    if (view === "list") {
      setView("phases")
      setPhaseIndex(0)
      setAgentIndex(0)
      setExpanded(false)
      setScroll(0)
      setFilter("all")
      return
    }
    if (view === "phases") {
      if (!agents.length) return
      setView("agents")
      if (run) adapter?.onWorkflowOpen?.(run)
      return
    }
    if (view === "agents") {
      if (agent) setView("detail")
      return
    }
    if (forward) return
    setExpanded((value) => !value)
    setScroll(0)
  }
  const followLaunch = (pending: Promise<string>) => {
    void pending.then((runId) => {
      if (!mounted.current) return
      setHistory(false)
      setRunID(runId)
      setView("phases")
      setPhaseIndex(0)
      setAgentIndex(0)
      setExpanded(false)
      setScroll(0)
      setFilter("all")
    }).catch((error) => {
      if (mounted.current) done.current(`Workflow launch failed: ${String(error)}`)
    }).finally(() => {
      if (!mounted.current) return
      controlling.current = false
      if (navigation?.current?.pendingLaunch === pending) delete navigation.current.pendingLaunch
    })
  }
  useEffect(() => {
    if (saved?.pendingLaunch) followLaunch(saved.pendingLaunch)
  }, [])
  useInput((input, key, event) => {
    if (saveDraft) return
    if (confirmation) {
      event.stopImmediatePropagation()
      if (key.escape || key.leftArrow || input === "n") {
        setConfirmation(undefined)
        return
      }
      if (!key.return && input !== "y") return
      const target = confirmation
      setConfirmation(undefined)
      void Promise.resolve(
        target.agent
          ? adapter.killAgent?.(target.run.runId, target.agent.id, target.agent.sessionId)
          : adapter.kill?.(target.run.runId),
      )
        .then((result) => {
          if (result === false) throw new Error("Agent is no longer running")
        })
        .catch((error) => {
          if (mounted.current) done.current(`Workflow stop failed: ${String(error)}`)
        })
      return
    }
    if (input === "s" && view !== "list" && run && adapter?.save) {
      event.stopImmediatePropagation()
      changeSave({ runId: run.runId, kind: run.kind ?? "dynamic", name: run.workflowName, scope: "project" })
      return
    }
    if (input === "h" && view === "list" && adapter?.loadHistory) {
      event.stopImmediatePropagation()
      setHistory((value) => !value)
      setRunID(undefined)
      setPhaseIndex(0)
      setAgentIndex(0)
      setExpanded(false)
      setScroll(0)
      setFilter("all")
      return
    }
    if (input === "f" && view === "agents") {
      event.stopImmediatePropagation()
      const filters = ["all", "running", "completed", "failed", "stopped"] as const
      setFilter(filters[(filters.indexOf(filter) + 1) % filters.length]!)
      setAgentIndex(0)
      setScroll(0)
      return
    }
    if (canRelaunch && run && (input === "r" || input === "n")) {
      event.stopImmediatePropagation()
      if (controlling.current || navigation?.current?.pendingLaunch) return
      controlling.current = true
      const pending = adapter.relaunch!(run.runId, input === "r" ? "resume" : "rerun")
      if (navigation?.current) navigation.current.pendingLaunch = pending
      followLaunch(pending)
      return
    }
    if (
      run &&
      activeRunIDs.has(run.runId) &&
      ((input === "p" && adapter?.pause) || (input === "r" && (view === "agents" || view === "detail") && adapter?.restartAgent))
    ) {
      event.stopImmediatePropagation()
      if (controlling.current || (input === "r" && agent?.status !== "running")) return
      controlling.current = true
      const pending =
        input === "p"
          ? () => adapter!.pause!(run)
          : () => adapter!.restartAgent!(run.runId, agent!.id, agent!.sessionId)
      void Promise.resolve()
        .then(pending)
        .catch((error) => {
          if (mounted.current)
            done.current(`Workflow ${input === "p" ? "pause/resume" : "restart"} failed: ${String(error)}`)
        })
        .finally(() => {
          controlling.current = false
        })
      return
    }
    if (key.leftArrow || key.escape) {
      event.stopImmediatePropagation()
      back()
      return
    }
    if (key.rightArrow || key.return) {
      event.stopImmediatePropagation()
      if (run) enter(key.rightArrow)
      return
    }
    if (key.tab && !adapter?.startAtList && runs.length > 1) {
      event.stopImmediatePropagation()
      const index = runs.findIndex((item) => item.runId === run?.runId)
      setRunID(runs[(index + (key.shift ? -1 : 1) + runs.length) % runs.length]!.runId)
      setPhaseIndex(0)
      setAgentIndex(0)
      setView("phases")
      setExpanded(false)
      setScroll(0)
      setFilter("all")
      return
    }
    if (
      view === "detail" &&
      expanded &&
      (input === "j" || input === "k" || key.wheelDown || key.wheelUp || key.pageDown || key.pageUp)
    ) {
      event.stopImmediatePropagation()
      const amount = key.pageDown ? detailRows : key.pageUp ? -detailRows : input === "j" || key.wheelDown ? 3 : -3
      setScroll(Math.max(0, Math.min(Math.max(0, contentLines.length - detailRows), top + amount)))
      return
    }
    if (key.upArrow || key.downArrow || key.wheelDown || key.wheelUp) {
      event.stopImmediatePropagation()
      const direction = key.upArrow || key.wheelUp ? -1 : 1
      if (view === "list") {
        setRunID(runs[clampSelected(runs.indexOf(run!) + direction, runs.length)]?.runId)
        return
      }
      if (view === "phases") {
        setPhaseIndex(clampSelected(selectedPhase + direction, phases.length))
        setAgentIndex(0)
      } else setAgentIndex(clampSelected(selectedAgent + direction, agents.length))
      if (view === "detail") setExpanded(false)
      setScroll(0)
      return
    }
    if (input === "x" && run && activeRunIDs.has(run.runId)) {
      event.stopImmediatePropagation()
      if ((view === "agents" || view === "detail") && (!agent || agent.status === "done")) return
      setConfirmation({ run, agent: view === "list" || view === "phases" ? undefined : agent })
    }
  })
  const leftHeading = wrapText(sidebarTitle, sidebarWidth - 3, "truncate-end")
  const rightHeading = wrapText(
    view === "detail" ? (agent ? agentLabel(agent) : "Agent") : `${phaseName} · ${agents.length} agents`,
    rightWidth - 2,
    "truncate-end",
  )
  const pageRange = expanded
    ? wrapText(
        `lines ${top + 1}–${Math.min(top + detailRows, contentLines.length)} of ${contentLines.length}${top + detailRows < contentLines.length ? " ↓" : ""}`,
        frameWidth - 6,
        "truncate-end",
      )
    : ""
  if (saveDraft && adapter?.save)
    return <SaveWorkflowDialog draft={saveDraft} adapter={adapter.save} onChange={changeSave} onDone={onDone} />
  if (confirmation)
    return (
      <Dialog
        title={
          confirmation.agent
            ? `Kill agent "${confirmation.agent.label ?? confirmation.agent.id}"?`
            : `Kill workflow "${confirmation.run.workflowName}"?`
        }
        onCancel={() => setConfirmation(undefined)}
        color="warning"
      >
        <Text>Press y to confirm, or n/Esc to cancel.</Text>
      </Dialog>
    )
  if (view === "list")
    return (
      <Dialog
        title={history ? "Workflow history" : "Workflows"}
        color="background"
        onCancel={back}
        isCancelActive={!canRelaunch}
        inputGuide={() => (
          <Text dimColor italic wrap="truncate-end">
            {runs.length ? width < 60 ? "↑↓ · ↵ view · " : "↑/↓ select · Enter view · " : ""}
            {adapter?.loadHistory ? `h ${history ? "active" : "history"} · ` : ""}
            {canRelaunch ? "r resume · n rerun · " : ""}
            {active && width >= 80 ? `x stop · ${adapter?.pause ? `p ${run?.status === "paused" ? "resume" : "pause"} · ` : ""}` : ""}
            Esc to close
          </Text>
        )}
      >
        <Box ref={clockRef} flexDirection="column">
          {runs.length ? runs.slice(runWindow.start, runWindow.end).map((item, index) => (
            <React.Fragment key={item.runId}>
              {index === 0 || item.kind !== runs[runWindow.start + index - 1]?.kind ? (
                <Box marginTop={index ? 1 : 0}>
                  <Text dimColor>{item.kind === "static" ? "Static · user-defined workflow" : "Dynamic · model-generated workflow"}</Text>
                </Box>
              ) : null}
              <Box>
                <Box flexGrow={1} flexBasis={0} minWidth={0} marginRight={1}>
                  <Text color={item.runId === run?.runId ? "permission" : undefined} wrap="truncate-end">
                    {item.runId === run?.runId ? "❯ " : "  "}
                    {item.workflowName}
                    {item.description ? `  ${item.description}` : ""}
                  </Text>
                </Box>
                <Text dimColor>
                  {item.agents.filter((agent) => agent.status === "done").length}/{item.agentCount} agents · <Text dimColor={false} color={item.status === "failed" ? "error" : item.status === "paused" || item.status === "permission" || item.status === "killed" ? "warning" : item.status === "completed" ? "success" : "text"}>{item.status === "killed" ? "stopped" : item.status}</Text>
                </Text>
              </Box>
            </React.Fragment>
          )) : (
            <Text dimColor>{history ? "No workflow history in this session." : "No active workflows in this session."}</Text>
          )}
        </Box>
      </Dialog>
    )
  return (
    <Box ref={clockRef} width={width} height={height} flexDirection="column" overflow="hidden">
      <Box
        borderStyle="single"
        borderLeft={false}
        borderRight={false}
        borderBottom={false}
        flexDirection="column"
        flexShrink={0}
      >
        <Box flexDirection="column" paddingX={1}>
          <Text color="permission" bold wrap="truncate-end">
            {run?.workflowName ?? "Workflows"}
          </Text>
          <Box>
            <Box flexGrow={1} flexBasis={0} minWidth={0} marginRight={1}>
              <Text dimColor wrap="truncate-end">
                {run?.description ?? ""}
              </Text>
            </Box>
            <Box flexShrink={0}>
              <Text dimColor>
                {run
                  ? `${run.taskCount === undefined ? `${run.agents.filter((item) => item.status === "done").length}/${run.agentCount} agents` : `${run.completedTaskCount ?? 0}/${run.taskCount} tasks · ${run.agentCount} agents`} · ${duration((activeRunIDs.has(run.runId) ? Date.now() : run.updatedAt) - run.startedAt)}${active ? "" : ` · ${run.status === "killed" ? "stopped" : run.status}`}`
                  : history ? "No workflow history" : "No active workflows"}
              </Text>
            </Box>
          </Box>
          {run?.waiting ? <Text color="warning" bold wrap="truncate-end">{run.waiting}</Text> : null}
        </Box>
      </Box>
      <Box marginTop={1} marginX={1} flexDirection="column" flexGrow={1} minHeight={0}>
        <Text wrap="truncate-end">
          {"╭ "}
          {leftHeading} {"─".repeat(Math.max(0, sidebarWidth - stringWidth(leftHeading) - 3))}
          {"┬ "}
          {rightHeading} {"─".repeat(Math.max(0, rightWidth - stringWidth(rightHeading) - 2))}
          {"╮"}
        </Text>
        <Box borderStyle="round" borderTop={false} borderBottom={false} flexGrow={1} minHeight={0}>
          <Box
            width={sidebarWidth}
            flexShrink={0}
            borderStyle="single"
            borderLeft={false}
            borderTop={false}
            borderBottom={false}
            paddingX={1}
            flexDirection="column"
            overflow="hidden"
          >
            {view === "detail"
              ? agents.slice(sidebarWindow.start, sidebarWindow.end).map((item, index) => (
                  <Text
                    key={item.id}
                    color={sidebarWindow.start + index === selectedAgent ? "permission" : undefined}
                    wrap="truncate-end"
                  >
                    {sidebarWindow.start + index === selectedAgent ? "❯ " : "  "}
                    <Text color={agentColor(item)}>{agentGlyph(item)}</Text> {agentLabel(item)}
                  </Text>
                ))
              : phases.slice(sidebarWindow.start, sidebarWindow.end).map((item, index) => (
                  <Text
                    key={item.title}
                    color={sidebarWindow.start + index === selectedPhase ? "permission" : undefined}
                    wrap="truncate-end"
                  >
                    {view === "phases" && sidebarWindow.start + index === selectedPhase ? "❯ " : "  "}
                    {item.status === "done" &&
                    filterAgentsByPhase(run?.agents ?? [], item.title).every((agent) => agent.resultKind === "ok") ? (
                      <Text color="success">{PHASE_MARK.done}</Text>
                    ) : (
                      sidebarWindow.start + index + 1
                    )}{" "}
                    {run?.phaseNames?.[item.title] ?? item.title}
                    {item.total ? ` ${item.done}/${item.total}` : ""}
                  </Text>
                ))}
          </Box>
          <Box flexGrow={1} minWidth={0} paddingLeft={1} paddingRight={1} flexDirection="column" overflow="hidden">
            {view === "detail" && agent ? (
              <>
                {contentLines.slice(expanded ? top : 0, (expanded ? top : 0) + detailRows).map((line, index) => (
                  <Text
                    key={index}
                    dimColor
                    wrap="truncate-end"
                    bold={line.startsWith("Prompt ·") || line.startsWith("Activity") || line.startsWith("Outcome")}
                  >
                    <Ansi>{line || " "}</Ansi>
                  </Text>
                ))}
              </>
            ) : agents.length ? (
              agents.slice(agentsWindow.start, agentsWindow.end).map((item, index) => (
                <Box key={item.id} justifyContent="space-between">
                  <Box flexGrow={1} flexBasis={0} minWidth={0}>
                    <Text
                      color={
                        view === "agents" && agentsWindow.start + index === selectedAgent ? "permission" : undefined
                      }
                      wrap="truncate-end"
                    >
                      {view === "agents" && agentsWindow.start + index === selectedAgent ? "❯" : " "}
                      <Text color={agentColor(item)}>{agentGlyph(item)}</Text>{" "}
                      {wrapText(agentLabel(item), agentLabelWidth, "truncate-end")}
                      {" ".repeat(Math.max(0, agentLabelWidth - stringWidth(agentLabel(item))))}
                      {item.model ? ` ${item.model}` : ""} · {tokens(item.tokenCount)} tok
                    </Text>
                  </Box>
                  {item.startedAt ? (
                    <Box flexShrink={0} marginLeft={1}>
                      <Text
                        color={
                          view === "agents" && agentsWindow.start + index === selectedAgent ? "permission" : undefined
                        }
                      >
                        {duration((item.finishedAt ?? Date.now()) - item.startedAt)}
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              ))
            ) : (
              <Text dimColor>{phaseAgents.length ? "No agents match filter." : "No agents yet."}</Text>
            )}
          </Box>
        </Box>
        <Text wrap="truncate-end">
          {"╰"}
          {"─".repeat(Math.max(0, frameWidth - 2 - (pageRange ? stringWidth(pageRange) + 3 : 0)))}
          {pageRange ? <Text dimColor>{`  ${pageRange} `}</Text> : null}
          {"╯"}
        </Text>
      </Box>
      <Box marginX={1} flexShrink={0}>
        <Box flexGrow={1} minWidth={0}>
          <Text dimColor italic wrap="truncate-end">
            {canRelaunch ? "r resume · n rerun · " : ""}
            {width < 60
              ? `${view === "detail" ? (expanded ? "↵ collapse" : "↵ expand") : "↑/↓ select"} · esc back`
              : `↑/↓ ${view === "detail" ? "agent" : "select"}${view === "detail" ? (expanded ? " · j/k scroll · ↵ collapse" : " · ↵ expand") : ""}${!adapter?.startAtList && runs.length > 1 ? ` · tab workflow ${runs.indexOf(run!) + 1}/${runs.length}` : ""}${active ? ` · x ${view === "phases" ? "stop workflow" : "stop"}` : ""}${active && view !== "phases" && adapter?.restartAgent ? " · r restart" : ""}${active && adapter?.pause ? ` · p ${run?.status === "paused" ? "resume" : "pause"}` : ""}${view === "agents" ? ` · f filter${filter === "all" ? "" : `: ${filter}`}` : ""} · esc back${run && adapter?.save ? " · s save" : ""}`}
          </Text>
        </Box>
      </Box>
    </Box>
  )
}
function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m${seconds % 60}s`
      : `${Math.floor(seconds / 3600)}h${Math.floor(seconds / 60) % 60}m`
}
function tokens(value?: number) {
  return value === undefined ? "—" : formatTokens(value)
}
function agentLabel(agent: AgentProgress) {
  const label = agent.label ?? `Agent ${agent.id}`
  return agent.role && agent.attempt ? `${agent.role} #${agent.attempt} · ${label}` : label
}
function agentGlyph(agent: AgentProgress) {
  return agent.status === "running"
    ? "•"
    : agent.status === "paused"
      ? "Ⅱ"
      : agentVisual(agent).mark
}
function agentColor(agent: AgentProgress) {
  return agent.status === "running"
    ? "subtle"
    : agent.status === "paused"
      ? "warning"
      : agentVisual(agent).color
}
