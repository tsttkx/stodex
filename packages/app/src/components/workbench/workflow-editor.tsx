import { createEffect, createMemo, createUniqueId, For, Index, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import type { Workbench } from "@stodex-ai/schema/workbench"
import type { Agent } from "@stodex-ai/sdk/v2"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { useLanguage } from "@/context/language"
import { agentCharacter, agentCharacters } from "@/utils/agent-character"
import { WorkbenchIcon } from "./icon"
import { useWorkbenchText } from "./copy"
import { useWorkflowText } from "./workflow-copy"
import { groups, seedConfig, workflowPorts, workflowTools, WorkflowIcon } from "./workflow-nodes"
import { WorkflowNodeConfig } from "./workflow-node-config"
import { WorkflowPanelResize } from "./workflow-panel-resize"
import { workflowCardHeight, workflowNodeSummary } from "./workflow-node-summary"
import "./workflow-node-summary.css"
import { workflowShortcut, workflowShortcutText, workflowShortcutAria, type WorkflowShortcut } from "./workflow-shortcuts"

const nodeWidth = 238
const portTop = 24
const portGap = 25
const loopPadding = 24
const canvasControl = ".wb-node-body, .wb-port, .wb-edge-hit, .wb-loop-add"
const nextID = () => `n_${crypto.randomUUID()}`
const bound = (value: number) => Math.min(20_000, Math.max(-20_000, value))
type Point = { x: number; y: number }
type NodeBox = Point & { width: number; height: number; child?: Point }
type GraphLayout = { boxes: Map<string, NodeBox>; left: number; top: number; right: number; bottom: number }
type Drag = { id: string; scope: string; from: Point; shift: Point; positions: Map<string, Point> }
type Gesture = { id: number; scope: string; from: Point; to: Point }
type ClipboardGraph = Workbench.Graph & { scopes: Record<string, Workbench.Graph>; depth: number }

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

export default function WorkflowEditor(props: {
  value: Workbench.Workflow
  directory: string
  disabled: boolean
  readOnly?: boolean
  reachedNodes?: ReadonlySet<string>
  inspectorHidden?: boolean
  returnPanelLabel?: string
  onInspect: () => void
  onLeaveInspector: () => void
  active: boolean
  focused: boolean
  agents: Agent[]
  onChange: (value: Workbench.Workflow, group?: string) => void
  undo: () => void
  redo: () => void
  canUndo: boolean
  canRedo: boolean
  history: () => void
  save: () => void
  run: () => void
  runStep: (node: Workbench.Node) => void
  onEditCode?: (instructions: string) => void
  toggleFocus: () => void
}) {
  const t = useWorkbenchText()
  const w = useWorkflowText()
  const language = useLanguage()
  const [state, set] = createStore({
    path: [] as string[],
    editScope: undefined as string | undefined,
    selected: "",
    marked: [] as string[],
    edge: undefined as Workbench.Edge | undefined,
    zoom: 1,
    tool: "select" as "select" | "pan",
    menu: false,
    nodesMenu: true,
    search: "",
    error: "",
    viewport: { x: 0, y: 0, width: 0, height: 0 },
    connecting: undefined as { id: string; branch: string | undefined } | undefined,
    drag: undefined as Drag | undefined,
    pan: undefined as { id: number; from: Point; origin: Point } | undefined,
    marquee: undefined as Gesture | undefined,
    space: false,
  })
  let canvas!: HTMLDivElement
  let search!: HTMLInputElement
  let dragged = false
  let clipboard: ClipboardGraph | undefined
  const fingers = new Map<number, Point>()
  const hand = () => state.tool === "pan" || state.space
  const scope = () => state.path.at(-1)
  const graphFor = (id: string) => id ? props.value.scopes?.[id] : props.value
  const graphNodes = createMemo(() => new Map(
    [["", props.value] as const, ...Object.entries(props.value.scopes ?? {})]
      .flatMap(([scope, graph]) => graph.nodes.map((node) => [node.id, { node, scope }] as const)),
  ))
  const node = (id: string) => graphNodes().get(id)?.node
  const summaries = createMemo(() => new Map([...graphNodes()].map(([id, entry]) => [
    id, workflowNodeSummary(entry.node, language.locale().startsWith("zh")),
  ])))
  const findRoom = (item: Workbench.Node) => workflowCardHeight(summaries().get(item.id)!, workflowPorts(item).length)
  const containingScope = (id: string) => graphNodes().get(id)?.scope
  const editScope = () => state.editScope ?? scope() ?? ""
  const graph = () => graphFor(editScope()) ?? props.value
  const ancestors = (id: string) => {
    const scopes: string[] = []
    for (let current = id; current && !scopes.includes(current); current = containingScope(current) ?? "")
      scopes.unshift(current)
    return scopes
  }
  const selected = createMemo(() => node(state.selected))
  createEffect(on(() => !!selected(), (present) => {
    if (!present) props.onLeaveInspector()
  }, { defer: true }))
  const selection = createMemo(() => new Set(state.selected ? [state.selected] : state.marked))
  const position = (node: Workbench.Node): Point => {
    const drag = state.drag
    const saved = drag?.positions.get(node.id)
    return drag && saved ? { x: bound(saved.x + drag.shift.x), y: bound(saved.y + drag.shift.y) } : node
  }
  const layouts = createMemo(() => {
    const layouts = new Map<string, GraphLayout>()
    const place = (id: string, depth: number): GraphLayout => {
      const graph = graphFor(id)
      const boxes = new Map<string, NodeBox>()
      const shifted = new Set<string>()
      // Old graphs stored coordinates for compact cards. Only reflow the displayed boxes.
      for (const node of [...(graph?.nodes ?? [])].sort((a, b) => a.x - b.x || a.y - b.y)) {
        const at = position(node)
        const height = findRoom(node)
        const inner = node.kind === "loop" && depth < 3 && graphFor(node.id) ? place(node.id, depth + 1) : undefined
        const box: NodeBox = inner ? {
          ...at,
          child: { x: loopPadding - Math.min(0, inner.left), y: height + loopPadding - Math.min(0, inner.top) },
          width: Math.max(nodeWidth, inner.right - Math.min(0, inner.left) + 2 * loopPadding),
          height: height + inner.bottom - Math.min(0, inner.top) + 2 * loopPadding,
        } : { ...at, width: nodeWidth, height }
        for (const [id, previous] of boxes) {
          const original = graphNodes().get(id)?.node
          if (!box.child && !previous.child && original && Math.abs(at.x - original.x) < 8
            && at.y >= original.y + 62 && box.y < previous.y + previous.height + 16) {
            box.y = previous.y + previous.height + 16
          }
          if (!box.child && !previous.child && !shifted.has(id)) continue
          if (box.y >= previous.y + previous.height + loopPadding || box.y + box.height + loopPadding <= previous.y) continue
          if (box.x < previous.x + previous.width + 52 && box.x + box.width > previous.x)
            box.x = previous.x + previous.width + 52
        }
        boxes.set(node.id, box)
        if (box.x !== at.x) shifted.add(node.id)
      }
      const values = [...boxes.values()]
      const layout = {
        boxes,
        left: values.length ? Math.min(...values.map((box) => box.x)) : 0,
        top: values.length ? Math.min(...values.map((box) => box.y)) : 0,
        right: values.length ? Math.max(...values.map((box) => box.x + box.width)) : nodeWidth,
        bottom: values.length ? Math.max(...values.map((box) => box.y + box.height)) : 60,
      }
      layouts.set(id, layout)
      return layout
    }
    place(scope() ?? "", 0)
    return layouts
  })
  const bounds = () => layouts().get(scope() ?? "")!
  const absoluteBoxes = createMemo(() => {
    const boxes = new Map<string, NodeBox>()
    const collect = (graphID: string, origin: Point, depth: number) => {
      if (depth > 3) return
      for (const [id, local] of layouts().get(graphID)?.boxes ?? []) {
        const box = { ...local, x: local.x + origin.x, y: local.y + origin.y }
        boxes.set(id, box)
        if (local.child) collect(id, { x: box.x + local.child.x, y: box.y + local.child.y }, depth + 1)
      }
    }
    collect(scope() ?? "", { x: 0, y: 0 }, 0)
    return boxes
  })
  const minimap = createMemo(() => ({
    left: Math.min(bounds().left - 48, -state.viewport.x / state.zoom),
    top: Math.min(bounds().top - 48, -state.viewport.y / state.zoom),
    right: Math.max(bounds().right + 48, (state.viewport.width - state.viewport.x) / state.zoom),
    bottom: Math.max(bounds().bottom + 48, (state.viewport.height - state.viewport.y) / state.zoom),
  }))
  createResizeObserver(() => canvas, ({ width, height }) => {
    if (!width || !height) return
    const first = !state.viewport.width
    const node = width < state.viewport.width ? selected() : undefined
    set("viewport", { width, height })
    if (first) fit()
    if (node) reveal(node)
  })
  createEffect(() => {
    const valid = state.path.filter((id) => !!props.value.scopes?.[id])
    if (valid.length !== state.path.length || (state.editScope && !props.value.scopes?.[state.editScope]))
      set({ path: valid, editScope: undefined, selected: "", marked: [], edge: undefined, connecting: undefined })
    if (state.selected && !node(state.selected)) set("selected", "")
  })
  const change = (canvas: Workbench.Graph, group?: string, otherScopes = props.value.scopes, id = editScope()) => {
    props.onChange(id
      ? { ...props.value, scopes: { ...otherScopes, [id]: canvas } }
      : { ...props.value, nodes: canvas.nodes, edges: canvas.edges, scopes: otherScopes }, group)
  }
  const edit = (update: Partial<Workbench.Node>, id = state.selected, group = `edit:${id}`) => {
    const entry = graphNodes().get(id)
    const canvas = entry && graphFor(entry.scope)
    if (!entry || !canvas) return
    const old = entry.node
    const next = { ...old, ...update }
    const endings = workflowPorts(next)
    const edges = canvas.edges.flatMap((edge) => {
      if (edge.source !== id) return [edge]
      const branch = old.config?.branches === undefined && next.config?.branches && edge.branch === "no" ? "else"
        : old.config?.branches && !next.config?.branches && edge.branch === "else" ? "no" : edge.branch
      return endings.some((port) => port.id === branch) ? [{ ...edge, branch }] : []
    })
    change({ nodes: canvas.nodes.map((node) => node.id === id ? next : node), edges }, group, props.value.scopes, entry.scope)
  }
  const portText = (port: { id?: string; text?: string }) =>
    port.text ?? (port.id === "yes" || port.id === "no" ? t(port.id) : w(port.id === "error" ? "errorPort" : port.id === "else" ? "else" : "defaultPort"))
  const link = (source: string, target: string, branch?: string) => {
    const from = graphNodes().get(source)
    const to = graphNodes().get(target)
    if (!from || !to || from.scope !== to.scope || to.node.kind === "start" ||
      !workflowPorts(from.node).some((port) => port.id === branch)) return false
    const canvas = graphFor(from.scope)
    if (!canvas) return false
    const visited = new Set<string>()
    const reaches = (id: string): boolean => {
      if (id === source) return true
      if (visited.has(id)) return false
      visited.add(id)
      return canvas.edges.some((edge) => edge.source === id && reaches(edge.target))
    }
    if (reaches(target)) {
      set({ error: t("connectionCycle"), menu: false })
      return false
    }
    if (!canvas.edges.some((edge) => edge.source === source && edge.target === target && edge.branch === branch))
      change({ ...canvas, edges: [...canvas.edges, { source, target, branch }] }, undefined, props.value.scopes, from.scope)
    set({ connecting: undefined, menu: false, error: "" })
    return true
  }
  const disconnect = (edge: Workbench.Edge) => change({
    ...graph(), edges: graph().edges.filter((item) =>
      item.source !== edge.source || item.target !== edge.target || item.branch !== edge.branch,
    ),
  })
  const select = (id: string) => {
    if (state.connecting && id !== state.connecting.id && link(state.connecting.id, id, state.connecting.branch)) return
    set({ selected: id, editScope: containingScope(id), marked: [], edge: undefined, connecting: undefined, menu: false })
    props.onInspect()
  }
  const remove = (ids: ReadonlySet<string>) => {
    if (props.disabled) return
    const removed = new Set(graph().nodes.filter((node) => node.kind !== "start" && ids.has(node.id)).map((node) => node.id))
    if (!removed.size) return
    const scopes = new Map(Object.entries(props.value.scopes ?? {}))
    const forget = (id: string) => {
      const nested = scopes.get(id)
      if (!nested) return
      scopes.delete(id)
      nested.nodes.forEach((node) => forget(node.id))
    }
    removed.forEach(forget)
    change({
      nodes: graph().nodes.filter((node) => !removed.has(node.id)),
      edges: graph().edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target)),
    }, undefined, Object.fromEntries(scopes))
    set({ selected: "", marked: [], edge: undefined, connecting: undefined, error: "" })
  }
  const add = (kind: Workbench.NodeKind, tool?: string, title?: string) => {
    const nested = kind === "loop" || kind === "iteration"
    if (graphNodes().size + (nested ? 3 : 1) > 64 || (nested && ancestors(editScope()).length >= 3)) return
    const previous = node(state.connecting?.id ?? state.selected) ?? graph().nodes.find((node) => node.kind === "start")
    const port = state.connecting?.branch ?? (previous ? workflowPorts(previous)[0]?.id : undefined)
    const after = graph().edges.find((edge) => edge.source === previous?.id && edge.branch === port && node(edge.target)?.kind === "output")
    const id = nextID()
    const x = bound((previous?.x ?? -state.viewport.x / state.zoom) + nodeWidth + 76)
    const y = (previous?.y ?? 96) + (previous ? (workflowPorts(previous).findIndex((item) => item.id === port) || 0) * portGap : 0)
    const siblings = graph().nodes.filter((node) => node.id !== after?.target && Math.abs(node.x - x) < nodeWidth)
    const freeY = siblings.some((node) => y < node.y + findRoom(node) + 16 && y + 92 > node.y)
      ? Math.max(y, ...siblings.map((node) => node.y + findRoom(node) + 38)) : y
    const item: Workbench.Node = {
      id, kind, title: title ?? w(kind),
      prompt: kind === "code" ? "return inputs.input" : kind === "template" ? "{{task}}" : "",
      agent: props.agents.find((agent) => agent.name === "general")?.name ?? props.agents[0]?.name ?? "general",
      x, y: bound(freeY),
      config: tool ? { tool } : seedConfig(kind),
    }
    const subsequent = after && kind !== "output"
      ? workflowPorts(item).map((port) => ({ source: id, target: after.target, branch: port.id })) : []
    const start: Workbench.Node = { id: nextID(), kind: "start", title: w("start"), prompt: "", agent: "general", x: 72, y: 100 }
    const output: Workbench.Node = { id: nextID(), kind: "output", title: w("output"), prompt: "", agent: "general",
      x: 400, y: 100, config: { references: { result: "task.item" } } }
    change({
      nodes: [...graph().nodes.map((node) => (subsequent.length && node.id === after?.target
        ? { ...node, x: bound(Math.max(node.x, x + nodeWidth + 76)) } : node)), item],
      edges: [
        ...graph().edges.filter((edge) => !subsequent.length || edge !== after),
        ...(previous && previous.kind !== "output" ? [{ source: previous.id, target: id, branch: port }] : []),
        ...subsequent,
      ],
    }, undefined, nested ? {
      ...props.value.scopes, [id]: { nodes: [start, output], edges: [{ source: start.id, target: output.id }] },
    } : props.value.scopes)
    set({ selected: id, marked: [], edge: undefined, menu: false, connecting: undefined, error: "" })
    props.onInspect()
  }
  const menu = (connecting?: { id: string; branch?: string }, target = connecting ? containingScope(connecting.id) : editScope()) => {
    if (props.disabled) return
    if (target !== editScope()) set({ editScope: target, selected: "", marked: [], edge: undefined })
    set({ connecting: connecting ? { ...connecting, branch: connecting.branch } : undefined,
      menu: true, nodesMenu: true, search: "", error: "" })
    queueMicrotask(() => search?.focus({ preventScroll: true }))
  }
  const visibleCanvasWidth = () => {
    const inspector = canvas.closest(".wb-flow-editor")?.querySelector(":scope > .wb-inspector:not([hidden])")
    const panel = inspector ?? canvas.closest(".wb-studio-editor")?.querySelector(":scope > .wb-studio-run-panel:not([hidden])")
    if (!panel || !panel.clientWidth) return canvas.clientWidth
    const width = panel.getBoundingClientRect().left - canvas.getBoundingClientRect().left
    // On a phone the inspector occupies the whole stage. Leave the canvas as it was.
    return width < 48 ? canvas.clientWidth : Math.min(canvas.clientWidth, width)
  }
  const reveal = (node: Workbench.Node) => {
    if (!canvas.isConnected || !canvas.clientWidth || !canvas.clientHeight) return
    const box = absoluteBoxes().get(node.id)
    if (!box) return
    const zoom = state.zoom
    const width = visibleCanvasWidth()
    const margin = 22
    const left = state.viewport.x + box.x * zoom
    const top = state.viewport.y + box.y * zoom
    set("viewport", {
      x: state.viewport.x + (left < margin ? margin - left : Math.min(0, width - margin - left - Math.min(box.width * zoom, Math.max(1, width - 2 * margin)))),
      y: state.viewport.y + (top < margin ? margin - top : Math.min(0, canvas.clientHeight - margin - top - Math.min(box.height * zoom, canvas.clientHeight - 2 * margin))),
    })
  }
  // Panels float over the stage. Opening or resizing them does not resize the canvas.
  createEffect(on([() => state.selected, () => props.inspectorHidden, () => props.active], () => {
    if (!props.active) return
    const target = selected() ?? (props.inspectorHidden && props.reachedNodes?.size ? node([...props.reachedNodes].at(-1)!) : undefined)
    if (!target) return
    const ensureVisible = () => {
      if (!state.pan && !state.drag && props.active) reveal(target)
    }
    const observer = new ResizeObserver(ensureVisible)
    const frame = requestAnimationFrame(() => {
      const panel = props.inspectorHidden
        ? canvas.closest(".wb-studio-editor")?.querySelector(":scope > .wb-studio-run-panel:not([hidden])")
        : canvas.closest(".wb-flow-editor")?.querySelector(":scope > .wb-inspector:not([hidden])")
      if (panel) observer.observe(panel)
      ensureVisible()
    })
    onCleanup(() => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    })
  }))
  const move = (next: number, point: Point = { x: visibleCanvasWidth() / 2, y: canvas.clientHeight / 2 }) => {
    const zoom = Math.max(Math.min(0.25, state.zoom), Math.min(2, next))
    const scale = zoom / state.zoom
    set({ zoom, viewport: { ...state.viewport,
      x: point.x - (point.x - state.viewport.x) * scale,
      y: point.y - (point.y - state.viewport.y) * scale,
    } })
  }
  const fit = () => {
    if (!canvas.clientWidth || !canvas.clientHeight) return
    const box = bounds()
    const width = box.right - box.left
    const height = box.bottom - box.top
    const available = visibleCanvasWidth()
    const zoom = Math.max(0.025, Math.min(1, (available - 48) / width, (canvas.clientHeight - 80) / height))
    set({ zoom, viewport: { ...state.viewport,
      x: (available - width * zoom) / 2 - box.left * zoom,
      y: (canvas.clientHeight - height * zoom) / 2 - box.top * zoom,
    } })
  }
  const subflow = (end: number) => {
    set({ path: state.path.slice(0, end), editScope: undefined, selected: "", marked: [], edge: undefined, error: "", connecting: undefined, menu: false })
    requestAnimationFrame(fit)
  }
  const point = (event: MouseEvent): Point => {
    const box = canvas.getBoundingClientRect()
    return { x: event.clientX - box.left, y: event.clientY - box.top }
  }
  const translate = (dx: number, dy: number) => set("viewport", { x: state.viewport.x + dx, y: state.viewport.y + dy })
  const touchGeometry = () => {
    const [a, b] = [...fingers.values()]
    return a && b ? { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: distance(a, b) } : undefined
  }
  const pointerEnd = (event: PointerEvent, cancel = false) => {
    const pinch = fingers.size > 1
    fingers.delete(event.pointerId)
    if (pinch) return
    const drag = state.drag
    const marquee = state.marquee
    const pan = state.pan
    set({ pan: undefined, drag: undefined, marquee: undefined })
    if (cancel) {
      set("connecting", undefined)
      return
    }
    if (drag && Math.hypot(drag.shift.x, drag.shift.y) * state.zoom > 3) {
      const canvas = graphFor(drag.scope)
      if (!canvas) return
      dragged = true
      change({ ...canvas, nodes: canvas.nodes.map((node) => {
        const start = drag.positions.get(node.id)
        return start ? { ...node, x: bound(start.x + drag.shift.x), y: bound(start.y + drag.shift.y) } : node
      }) }, `move:${drag.id}`, props.value.scopes, drag.scope)
      return
    }
    if (marquee && distance(marquee.from, marquee.to) > 4) {
      dragged = true
      const zoom = state.zoom
      const left = (Math.min(marquee.from.x, marquee.to.x) - state.viewport.x) / zoom
      const top = (Math.min(marquee.from.y, marquee.to.y) - state.viewport.y) / zoom
      const right = (Math.max(marquee.from.x, marquee.to.x) - state.viewport.x) / zoom
      const bottom = (Math.max(marquee.from.y, marquee.to.y) - state.viewport.y) / zoom
      const boxes = absoluteBoxes()
      set({ selected: "", editScope: marquee.scope, edge: undefined, marked: (graphFor(marquee.scope)?.nodes ?? []).flatMap((node) => {
        const box = boxes.get(node.id)
        return box && box.x < right && box.x + box.width > left && box.y < bottom && box.y + box.height > top ? [node.id] : []
      }) })
      return
    }
    if (pan && (dragged || distance(pan.from, point(event)) > 3)) {
      dragged = true
      return
    }
    if (!state.connecting) return
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-input-node]")
    if (target?.dataset.inputNode && !link(state.connecting.id, target.dataset.inputNode, state.connecting.branch))
      set("connecting", undefined)
  }
  onMount(() => {
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1
      if (!event.ctrlKey && !event.metaKey && (event.shiftKey || !event.deltaY)) {
        translate(-unit * (event.deltaX || event.deltaY), 0)
        return
      }
      move(state.zoom * Math.exp(-Math.max(-230, Math.min(230, event.deltaY * unit)) * 0.0025), point(event))
    }
    canvas.addEventListener("wheel", wheel, { passive: false })
    onCleanup(() => canvas.removeEventListener("wheel", wheel))
  })
  const arrange = () => {
    const placed = new Map<string, Point>()
    let x = 72
    for (let level = 0; level < graph().nodes.length; level++) {
      const ready = graph().nodes.filter((node) => !placed.has(node.id) &&
        graph().edges.every((edge) => edge.target !== node.id || placed.has(edge.source)))
      if (!ready.length) break
      const boxes = layouts().get(editScope())?.boxes
      let y = 96
      for (const node of ready) {
        placed.set(node.id, { x, y })
        y += Math.max(300, (boxes?.get(node.id)?.height ?? findRoom(node)) + 40)
      }
      x += Math.max(nodeWidth, ...ready.map(node => boxes?.get(node.id)?.width ?? nodeWidth)) + 74
    }
    change({
      ...graph(), nodes: graph().nodes.map((node) => {
        const place = placed.get(node.id)
        return place ? { ...node, ...place } : node
      }),
    })
    requestAnimationFrame(fit)
  }
  const variables = createMemo(() => {
    const refs = new Map<string, Workbench.Field["type"] | undefined>([["task", undefined]])
    for (const [name, value] of Object.entries(props.value.environment ?? {})) {
      const type = typeof value
      refs.set("env." + name, Array.isArray(value) ? "array" : value === null ? undefined :
        type === "string" || type === "number" || type === "boolean" ? type : "object")
    }
    if (editScope()) {
      refs.set("task.item", undefined)
      refs.set("task.index", "number")
      refs.set("task.previous", undefined)
    }
    // A nested run inherits the results available when its parent node starts.
    const path = ancestors(editScope())
    const scopes = [props.value, ...path.map(graphFor)]
    scopes.forEach((canvas, index) => {
      if (!canvas) return
      const pending = [path[index] ?? state.selected]
      const upstream = new Set<string>()
      while (pending.length) {
        const target = pending.pop()
        for (const edge of canvas.edges) {
          if (edge.target !== target || upstream.has(edge.source)) continue
          upstream.add(edge.source)
          pending.push(edge.source)
        }
      }
      for (const node of canvas.nodes.filter(node => upstream.has(node.id))) {
        refs.set(node.id, node.kind === "image-generation" ? "image" : node.kind === "video-generation" ? "video" : undefined)
        if (node.kind === "image-generation" && (node.config?.media?.count ?? 1) > 1) {
          refs.set(node.id + ".images", "array")
          for (let i = 0; i < node.config!.media!.count!; i++) refs.set(node.id + ".images." + i, "image")
        }
        for (const field of node.config?.fields ?? []) {
          refs.set(node.id + "." + field.name, field.type)
          if (node.kind === "start" && index === scopes.length - 1) refs.set("task." + field.name, field.type)
        }
        if (node.kind === "http" && node.config?.http) {
          refs.set(node.id + ".status_code", "number")
          refs.set(node.id + ".headers", "object")
          refs.set(node.id + ".body", "string")
          refs.set(node.id + ".files", "array")
        }
        if (node.kind === "aggregate") {
          for (const group of node.config?.groups ?? []) refs.set(node.id + "." + group.name, group.type)
          if (!node.config?.groups && node.config?.aggregateType) refs.set(node.id + ".output", node.config.aggregateType)
        }
        if (node.kind === "assign" && node.config?.variable) refs.set("vars." + node.config.variable, undefined)
        if (node.kind === "llm" && !node.config?.fields?.length) refs.set(node.id + ".text", "string")
        if (node.config?.method === "combined") {
          refs.set(node.id + ".result", "array")
          refs.set(node.id + ".first_record", undefined)
          refs.set(node.id + ".last_record", undefined)
        }
      }
    })
    return refs
  })
  const copy = () => {
    const items = graph().nodes.filter((node) => selection().has(node.id) && node.kind !== "start")
    if (!items.length) return
    const ids = new Set(items.map((node) => node.id))
    const scopes: Record<string, Workbench.Graph> = {}
    const depth = (node: Workbench.Node): number => {
      const child = props.value.scopes?.[node.id]
      if (!child) return 0
      scopes[node.id] = child
      return 1 + Math.max(0, ...child.nodes.map(depth))
    }
    return structuredClone({
      nodes: unwrap(items),
      edges: unwrap(graph().edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target))),
      scopes: unwrap(scopes),
      depth: Math.max(...items.map(depth)),
    })
  }
  const paste = (source: ClipboardGraph) => {
    const all = [...source.nodes, ...Object.values(source.scopes).flatMap((child) => child.nodes)]
    if (graphNodes().size + all.length > 64 || ancestors(editScope()).length + source.depth > 3) return
    const ids = new Map(all.map((node) => [node.id, nextID()]))
    const ref = (name: string) => {
      const dot = name.indexOf(".")
      return dot < 0 ? ids.get(name) ?? name : (ids.get(name.slice(0, dot)) ?? name.slice(0, dot)) + name.slice(dot)
    }
    const rule = (item: Workbench.Rule) => ({ ...item, input: ref(item.input) })
    const clone = (node: Workbench.Node, shift = 0): Workbench.Node => ({
      ...node, id: ids.get(node.id)!, x: bound(node.x + shift), y: bound(node.y + shift),
      prompt: node.prompt.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (matched, name: string) =>
        ref(name) === name ? matched : `{{${ref(name)}}}`),
      config: node.config && { ...node.config,
        input: node.config.input && ref(node.config.input),
        outputSelector: node.config.outputSelector && ref(node.config.outputSelector),
        references: node.config.references && Object.fromEntries(Object.entries(node.config.references).map(([key, name]) => [key, ref(name)])),
        branches: node.config.branches?.map((branch) => ({ ...branch, rules: branch.rules.map(rule) })),
        rules: node.config.rules?.map(rule),
        groups: node.config.groups?.map((group) => ({ ...group, inputs: group.inputs.map(ref) })),
        until: node.config.until && rule(node.config.until),
      },
    })
    const edge = (item: Workbench.Edge) => ({ ...item, source: ids.get(item.source)!, target: ids.get(item.target)! })
    const roots = source.nodes.map((node) => clone(node, 32))
    change({
      nodes: [...graph().nodes, ...roots],
      edges: [...graph().edges, ...source.edges.map(edge)],
    }, undefined, {
      ...props.value.scopes,
      ...Object.fromEntries(Object.entries(source.scopes).map(([id, child]) =>
        [ids.get(id)!, { nodes: child.nodes.map((node) => clone(node)), edges: child.edges.map(edge) }],
      )),
    })
    set({ selected: "", marked: roots.map((node) => node.id), connecting: undefined, edge: undefined, menu: false })
    canvas.focus({ preventScroll: true })
    requestAnimationFrame(() => { if (roots[0]) reveal(roots[0]) })
  }
  const actions: Record<WorkflowShortcut, () => void> = {
    undo: props.undo, redo: props.redo, save: props.save, run: props.run, history: props.history,
    pointer: () => set({ tool: "select", space: false }),
    hand: () => set({ tool: "pan", space: false }),
    pan: () => set("space", true),
    organize: arrange,
    fit,
    zoomIn: () => move(state.zoom + 0.1),
    zoomOut: () => move(state.zoom - 0.1),
    actual: () => move(1),
    half: () => move(0.5),
    focus: props.toggleFocus,
    copy: () => { clipboard = copy() ?? clipboard },
    paste: () => { if (clipboard) paste(clipboard) },
    duplicate: () => { const source = copy(); if (source) paste(source) },
    remove: () => {
      if (state.edge) {
        disconnect(state.edge)
        set("edge", undefined)
      } else remove(selection())
      canvas.focus({ preventScroll: true })
    },
    escape: () => {
      if (state.menu || state.connecting) set({ menu: false, connecting: undefined })
      else if (selection().size || state.edge) set({ selected: "", marked: [], edge: undefined })
      else if (scope()) subflow(state.path.length - 1)
      canvas.focus({ preventScroll: true })
    },
  }
  onMount(() => {
    const handle = (event: KeyboardEvent) => {
      if (!props.active || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const target = event.target instanceof Element ? event.target : undefined
      if (target && target !== document.body && !target.closest(".wb-studio")) return
      if (target?.closest(".wb-studio-run-panel, .wb-studio-run-history")) return
      const action = workflowShortcut(event)
      if (!action) return
      if (action !== "save" && target?.closest("[data-workflow-code-editor]")) return
      const editable = target?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")
      if (action === "escape" && !(state.menu || state.connecting || selection().size || state.edge || scope())) return
      if (action !== "save" && action !== "escape" && editable) return
      if (action === "escape" && editable && !state.menu && !state.connecting) return
      if (action === "pan" && target?.closest("button,a,summary,[role=button]")) return
      if (props.disabled && !["escape", "zoomIn", "zoomOut", "fit", "actual", "half", "pan", "pointer", "hand"].includes(action)) return
      if (action === "copy" && (!selection().size || document.getSelection()?.isCollapsed === false)) return
      if (action === "paste" && !clipboard) return
      if (action === "duplicate" && !selection().size) return
      if (action === "remove" && !state.edge && !selection().size) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat || ["zoomIn", "zoomOut", "pan"].includes(action)) actions[action]()
    }
    const release = (event: KeyboardEvent) => { if (event.code === "Space" || event.key === " ") set("space", false) }
    const blur = () => { set({ space: false, pan: undefined, drag: undefined, marquee: undefined }); fingers.clear() }
    window.addEventListener("keydown", handle, true)
    window.addEventListener("keyup", release, true)
    window.addEventListener("blur", blur)
    onCleanup(() => {
      window.removeEventListener("keydown", handle, true)
      window.removeEventListener("keyup", release, true)
      window.removeEventListener("blur", blur)
    })
  })
  const toolbarButton = (name: Parameters<typeof w>[0], icon: Parameters<typeof WorkflowIcon>[0]["name"],
    shortcut: WorkflowShortcut, disabled = false, pressed?: boolean) => (
    <button type="button" title={`${w(name)} (${workflowShortcutText(shortcut)})`} aria-label={w(name)}
      aria-keyshortcuts={workflowShortcutAria(shortcut)} disabled={disabled} aria-pressed={pressed} onClick={actions[shortcut]}>
      <WorkflowIcon name={icon} />
    </button>
  )
  const matches = (kind: Workbench.NodeKind) => `${w(kind)} ${kind}`.toLowerCase().includes(state.search.toLowerCase().trim())
  const palette = createMemo(() => groups.map((group) => ({ label: group.label, kinds: group.kinds.filter(matches) })).filter((group) => group.kinds.length))
  const tools = createMemo(() => workflowTools.filter((tool) => `${tool.id} ${tool.label.join(" ")}`.toLowerCase().includes(state.search.toLowerCase().trim())))
  const renderGraph = (graphID: string): JSX.Element => {
    const layout = () => layouts().get(graphID)
    return <>
    <svg class="wb-connections" aria-label={w("connections")}>
      <For each={graphFor(graphID)?.edges}>{(edge) => {
        const curve = () => {
          const fromNode = node(edge.source)
          const from = layout()?.boxes.get(edge.source)
          const to = layout()?.boxes.get(edge.target)
          if (!fromNode || !from || !to) return ""
          const x = from.x + from.width
          const y = from.y + portTop + portGap * Math.max(0, workflowPorts(fromNode).findIndex((port) => port.id === edge.branch))
          const endY = to.y + portTop
          const bend = Math.max(48, Math.abs(to.x - x) / 2)
          return `M ${x} ${y} C ${x + bend} ${y}, ${to.x - bend} ${endY}, ${to.x} ${endY}`
        }
        const active = () => state.edge?.source === edge.source && state.edge?.target === edge.target && state.edge?.branch === edge.branch
        const choose = () => {
          if (!props.disabled) set({ edge, editScope: graphID, selected: "", marked: [], connecting: undefined, menu: false })
        }
        return <g role="button" tabIndex={props.disabled ? -1 : 0} aria-pressed={active()} aria-label={`${node(edge.source)?.title} → ${node(edge.target)?.title}`}
          onFocus={choose} onClick={() => { if (!dragged) choose() }}>
          <path class="wb-edge-line" d={curve()} data-branch={edge.branch} data-selected={active()} />
          <path class="wb-edge-hit" d={curve()} aria-hidden="true" />
        </g>
      }}</For>
    </svg>
    <For each={graphFor(graphID)?.nodes.map((node) => node.id)}>{(id) => {
      const item = () => node(id)!
      const box = () => layout()?.boxes.get(id)
      const ports = createMemo(() => workflowPorts(item()))
      const summary = () => summaries().get(id)!
      const summaryID = createUniqueId()
      return (
        <article class="wb-node" data-node-id={id} data-kind={item().kind} data-selected={selection().has(id)}
          data-run-reached={props.reachedNodes?.has(id) || undefined}
          data-inline-loop={!!box()?.child || undefined}
          style={{
            left: `${box()?.x ?? 0}px`, top: `${box()?.y ?? 0}px`,
            width: `${box()?.width ?? nodeWidth}px`, "min-height": `${box()?.height ?? findRoom(item())}px`,
          }}>
          <Show when={item().kind !== "start"}>
            <button class="wb-port wb-port-in" data-input-node={id} type="button" disabled={props.disabled}
              aria-label={`${t("connect")} → ${item().title}`} onClick={() => select(id)} />
          </Show>
          <button class="wb-node-body" type="button" aria-pressed={selection().has(id)} aria-label={item().title}
            aria-describedby={summary().rows.length ? summaryID : undefined}
            onClick={(event) => {
              if (event.detail === 0 || !dragged) select(id)
            }}
            onPointerDown={(event) => {
              if (props.disabled || state.connecting || event.button !== 0 || hand() || !event.isPrimary) return
              const items = selection().has(id) ? graphFor(graphID)?.nodes.filter((node) => selection().has(node.id)) ?? [] : [item()]
              set("drag", { id, scope: graphID, from: { x: event.clientX, y: event.clientY }, shift: { x: 0, y: 0 },
                positions: new Map(items.map((node) => [node.id, { x: node.x, y: node.y }])) })
              event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onKeyDown={(event) => {
              const shift = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }[event.key]
              if (!shift || props.disabled) return
              event.preventDefault()
              edit({ x: bound(item().x + shift[0]!), y: bound(item().y + shift[1]!) }, id, `move:${id}`)
            }}>
            <h3>
              <span class="wb-node-symbol">
                <Show when={item().kind === "agent"} fallback={<WorkflowIcon name={item().kind} />}>
                  <img loading="lazy" src={agentCharacters[agentCharacter(item().agent)].image} alt="" />
                </Show>
              </span>
              <span>{item().title || w(item().kind)}</span>
            </h3>
            <Show when={summary().rows.length}>
              <span class="wb-node-summary" id={summaryID}>
                <Index each={summary().rows}>{row => (
                  <span class="wb-summary-row" data-kind={row().kind}
                    title={row().tooltip ?? [row().label, row().value].filter(Boolean).join(" ")}
                    aria-label={row().tooltip}>
                    <Show when={row().kind === "field"} fallback={<Show when={row().label}><span class="wb-summary-label">{row().label}</span></Show>}>
                      <span class="wb-summary-variable" aria-hidden="true">{"{x}"}</span>
                    </Show>
                    <span class="wb-summary-value">{row().value}</span>
                    <Show when={row().required}><span class="wb-summary-hint">{row().required}</span></Show>
                    <Show when={row().icon}>{icon => <InterfaceIcon name={icon()} size={12} class="wb-summary-type" />}</Show>
                  </span>
                )}</Index>
              </span>
            </Show>
            <Show when={summary().description}><p class="wb-summary-description" title={summary().description}>{summary().description}</p></Show>
          </button>
          <Show when={ports().length > 1}>
            <For each={ports()}>{(port, index) =>
              <span class="wb-branch-label" style={{ top: `${portTop + index() * portGap}px` }}>{portText(port)}</span>
            }</For>
          </Show>
          <For each={ports()}>{(port, index) => (
            <button class="wb-port wb-port-out" type="button"
              style={{ top: `${portTop + index() * portGap}px` }}
              aria-label={`${t("connect")} ${item().title} · ${portText(port)}`} disabled={props.disabled}
              data-connecting={state.connecting?.id === id && state.connecting.branch === port.id}
              onPointerDown={(event) => {
                if (event.isPrimary && event.button === 0 && !hand()) set("connecting", { id, branch: port.id })
              }}
              onClick={() => menu({ id, branch: port.id })}><Icon name="plus" /></button>
          )}</For>
          <Show when={box()?.child}>
            {(origin) => (
              <div class="wb-loop-scope" data-loop-scope={id} aria-label={item().title || w("loop")}
                style={{ top: `${findRoom(item())}px` }}>
                <Show when={!props.disabled}>
                  <button type="button" class="wb-loop-add" data-add-loop-node={id}
                    aria-label={`${t("addNode")} · ${item().title || w("loop")}`}
                    title={t("addNode")} onClick={() => menu(undefined, id)}><Icon name="plus" /></button>
                </Show>
                <div class="wb-loop-graph"
                  style={{ left: `${origin().x}px`, top: `${origin().y - findRoom(item())}px` }}>
                  {renderGraph(id)}
                </div>
              </div>
            )}
          </Show>
        </article>
      )
    }}</For>
    </>
  }
  const targetScope = (target: EventTarget | null) =>
    (target instanceof Element ? target.closest<HTMLElement>("[data-loop-scope]")?.dataset.loopScope : undefined) ?? scope() ?? ""
  return (
    <div class="wb-flow-editor" data-read-only={props.readOnly || undefined}>
      <div class="wb-canvas-stage">
        <Show when={scope()}>
          <nav class="wb-flow-crumb" aria-label={w("nested")}>
            <button onClick={() => subflow(0)}>{w("root")}</button>
            <For each={state.path}>{(id, index) => (
              <><span>›</span><button onClick={() => subflow(index() + 1)}>{node(id)?.title}</button></>
            )}</For>
          </nav>
        </Show>
        <div class="wb-canvas" tabindex={0} aria-label={w("canvas")} data-tool={hand() ? "pan" : "select"} data-panning={!!state.pan} ref={canvas}
          onPointerDown={(event) => {
            if (!event.isPrimary && event.pointerType !== "touch") return
            const at = point(event)
            if (event.pointerType === "touch") {
              fingers.set(event.pointerId, at)
              if (fingers.size > 1) {
                dragged = true
                set({ pan: undefined, drag: undefined, marquee: undefined, connecting: undefined })
                fingers.forEach((_, id) => canvas.setPointerCapture(id))
                return
              }
            }
            dragged = false
            if (event.button !== 0 && event.button !== 1) return
            const item = event.target instanceof Element && event.target.closest(canvasControl)
            if (event.button === 0 && item && !hand()) return
            event.preventDefault()
            canvas.focus({ preventScroll: true })
            if (event.button === 1 || hand() || event.pointerType === "touch")
              set("pan", { id: event.pointerId, from: at, origin: { x: state.viewport.x, y: state.viewport.y } })
            else if (!props.disabled && !state.connecting)
              set("marquee", { id: event.pointerId, scope: targetScope(event.target), from: at, to: { ...at } })
            // Capturing on the card preserves its native click for a tap in hand mode.
            // Movement still bubbles to the canvas and suppresses that click after a pan.
            const capture = event.button === 0 && item && item.matches(".wb-node-body") ? item : canvas
            capture.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            const at = point(event)
            if (fingers.has(event.pointerId)) {
              const before = touchGeometry()
              fingers.set(event.pointerId, at)
              const after = touchGeometry()
              if (before && after && before.distance > 0) {
                move(state.zoom * after.distance / before.distance, before.center)
                translate(after.center.x - before.center.x, after.center.y - before.center.y)
                return
              }
            }
            const pan = state.pan
            if (pan?.id === event.pointerId) {
              if (!dragged && distance(pan.from, at) <= 3) return
              dragged = true
              set("viewport", { x: pan.origin.x + at.x - pan.from.x, y: pan.origin.y + at.y - pan.from.y })
              return
            }
            const marquee = state.marquee
            if (marquee?.id === event.pointerId) set("marquee", "to", at)
            const drag = state.drag
            if (drag) set("drag", "shift", { x: (event.clientX - drag.from.x) / state.zoom, y: (event.clientY - drag.from.y) / state.zoom })
          }}
          onPointerUp={(event) => pointerEnd(event)}
          onPointerCancel={(event) => pointerEnd(event, true)}
          onClick={(event) => {
            if (dragged || (event.target as Element).closest(canvasControl)) return
            set({ selected: "", editScope: targetScope(event.target), marked: [], edge: undefined, connecting: undefined, menu: false, error: "" })
          }}
          onDblClick={(event) => {
            if (!(event.target as Element).closest(canvasControl)) move(state.zoom * 1.2, point(event))
          }}
          onContextMenu={(event) => {
            if ((event.target as Element).closest(canvasControl)) return
            event.preventDefault()
            menu(undefined, targetScope(event.target))
          }}>
          <div class="wb-canvas-content" style={{
            transform: `translate3d(${state.viewport.x}px, ${state.viewport.y}px, 0) scale(${state.zoom})`,
          }}>
            {renderGraph(scope() ?? "")}
          </div>
          <Show when={state.marquee}>{(gesture) =>
            <div class="wb-marquee" style={{
              left: `${Math.min(gesture().from.x, gesture().to.x)}px`, top: `${Math.min(gesture().from.y, gesture().to.y)}px`,
              width: `${Math.abs(gesture().from.x - gesture().to.x)}px`, height: `${Math.abs(gesture().from.y - gesture().to.y)}px`,
            }} />
          }</Show>
        </div>
        <div class="wb-flow-controls">
          <div class="wb-minimap-row">
            <button class="wb-minimap" title={w("minimap")} aria-label={w("minimap")} onClick={(event) => {
              if (event.detail === 0) return fit()
              const box = event.currentTarget.querySelector("svg")?.getBoundingClientRect()
              if (!box) return
              const area = minimap()
              set("viewport", {
                x: visibleCanvasWidth() / 2 - (area.left + (event.clientX - box.left) / box.width * (area.right - area.left)) * state.zoom,
                y: canvas.clientHeight / 2 - (area.top + (event.clientY - box.top) / box.height * (area.bottom - area.top)) * state.zoom,
              })
            }}>
              <svg viewBox={`${minimap().left} ${minimap().top} ${minimap().right - minimap().left} ${minimap().bottom - minimap().top}`} preserveAspectRatio="none" aria-hidden="true">
                <For each={[...absoluteBoxes().keys()]}>{(id) => {
                  const box = () => absoluteBoxes().get(id)
                  return <rect class="wb-minimap-node" x={box()?.x} y={box()?.y} width={box()?.width} height={box()?.height} rx={10} />
                }}</For>
                <rect class="wb-minimap-viewport" x={-state.viewport.x / state.zoom} y={-state.viewport.y / state.zoom}
                  width={state.viewport.width / state.zoom} height={state.viewport.height / state.zoom} />
              </svg>
            </button>
          </div>
          <div class="wb-toolbar-row">
            <div class="wb-toolgroup">
              <button type="button" title={`${t("zoomOut")} (${workflowShortcutText("zoomOut")})`} aria-label={t("zoomOut")} aria-keyshortcuts={workflowShortcutAria("zoomOut")} onClick={actions.zoomOut}><WorkflowIcon name="zoomOut" /></button>
              <button type="button" title={`${w("fit")} (${workflowShortcutText("fit")})`} aria-label={w("fit")} aria-keyshortcuts={workflowShortcutAria("fit")} onClick={fit} class="wb-zoom-value">{Math.round(state.zoom * 100)}%</button>
              <button type="button" title={`${t("zoomIn")} (${workflowShortcutText("zoomIn")})`} aria-label={t("zoomIn")} aria-keyshortcuts={workflowShortcutAria("zoomIn")} onClick={actions.zoomIn}><WorkflowIcon name="zoomIn" /></button>
            </div>
            <div class="wb-toolgroup wb-toolgroup-edit">
              {toolbarButton("undo", "undo", "undo", !props.canUndo || props.disabled)}
              {toolbarButton("redo", "redo", "redo", !props.canRedo || props.disabled)}
              <span class="wb-toolgroup-divider" aria-hidden="true" />
              {toolbarButton("history", "clock", "history")}
            </div>
            <div class="wb-toolgroup wb-toolgroup-add">
              <button type="button" aria-expanded={state.menu} title={t("addNode")} aria-label={t("addNode")} disabled={props.disabled}
                onClick={() => state.menu ? set({ menu: false, connecting: undefined }) : menu()}><Icon name="plus" /></button>
              <span class="wb-toolgroup-divider" aria-hidden="true" />
              {toolbarButton("selection", "cursor", "pointer", false, !hand())}
              {toolbarButton("pan", "hand", "hand", false, hand())}
              <span class="wb-toolgroup-divider" aria-hidden="true" />
              <button type="button" title={`${t("arrange")} (${workflowShortcutText("organize")})`} aria-label={t("arrange")} aria-keyshortcuts={workflowShortcutAria("organize")} disabled={props.disabled} onClick={actions.organize}><Icon name="grid-plus" /></button>
              <Show when={!props.readOnly}>{toolbarButton("focusCanvas", "fit", "focus", false, props.focused)}</Show>
              <Show when={state.menu}>
                <section class="wb-node-palette" aria-label={t("addNode")}>
                  <label><WorkbenchIcon name="search" /><input ref={search} aria-label={w("nodeSearch")} placeholder={w("nodeSearch")}
                    value={state.search} onInput={(event) => set("search", event.currentTarget.value)} /></label>
                  <div class="wb-palette-tabs" role="group" aria-label={t("addNode")}>
                    <button type="button" aria-pressed={state.nodesMenu} onClick={() => set("nodesMenu", true)}>{w("nodes")}</button>
                    <button type="button" aria-pressed={!state.nodesMenu} onClick={() => set("nodesMenu", false)}>{w("tools")}</button>
                  </div>
                  <div class="wb-palette-scroll">
                    <Show when={state.nodesMenu} fallback={
                      <>
                        <For each={tools()}>{(tool) => (
                          <button class="wb-palette-item" type="button" onClick={() => add("tool", tool.id, tool.label[language.locale().startsWith("zh") ? 0 : 1])}>
                            <span class="wb-node-symbol" data-kind="tool"><WorkflowIcon name="tool" /></span>
                            <span>{tool.label[language.locale().startsWith("zh") ? 0 : 1]}</span>
                          </button>
                        )}</For>
                        <Show when={matches("tool")}><button class="wb-palette-item" type="button" onClick={() => add("tool")}>
                          <span class="wb-node-symbol" data-kind="tool"><WorkflowIcon name="tool" /></span>
                          <span>{w("tool")}</span>
                        </button></Show>
                      </>
                    }>
                      <For each={palette()} fallback={<p class="wb-help">{t("noMatch")}</p>}>{(group) => (
                        <div class="wb-palette-group">
                          <h3>{w(group.label)}</h3>
                          <For each={group.kinds}>{(kind) => (
                            <button class="wb-palette-item" type="button" data-node-kind={kind}
                              disabled={graphNodes().size + (kind === "loop" || kind === "iteration" ? 3 : 1) > 64 ||
                                ((kind === "loop" || kind === "iteration") && ancestors(editScope()).length >= 3)} onClick={() => add(kind)}>
                              <span class="wb-node-symbol" data-kind={kind}><WorkflowIcon name={kind} /></span>
                              <span>{w(kind)}</span>
                            </button>
                          )}</For>
                        </div>
                      )}</For>
                    </Show>
                  </div>
                </section>
              </Show>
            </div>
          </div>
        </div>
      </div>
      <Show when={selected()}>
        {(item) => (
          <aside class="wb-inspector" aria-label={t("edit")} hidden={props.inspectorHidden}>
            <WorkflowPanelResize />
            <header>
              <span class="wb-node-symbol" data-kind={item().kind}><WorkflowIcon name={item().kind} /></span>
              <h2><input aria-label={t("nodeName")} maxLength={100} placeholder={w(item().kind)} value={item().title}
                disabled={props.disabled} onInput={event => edit({ title: event.currentTarget.value })} /></h2>
              <Show when={props.returnPanelLabel}>{(label) => (
                <button class="wb-return-run" type="button" onClick={props.onLeaveInspector}>
                  <WorkbenchIcon name="back" />{label()}
                </button>
              )}</Show>
              <button type="button" title={w("runStep")} aria-label={w("runStep")} disabled={props.disabled}
                onClick={() => props.runStep(item())}><WorkflowIcon name="play" /></button>
              <button type="button" title={t("cancel")} aria-label={t("cancel")} onClick={() => set("selected", "")}><Icon name="close" /></button>
            </header>
            <div class="wb-inspector-scroll">
            <fieldset disabled={props.disabled}>
              <WorkflowNodeConfig node={item()} disabled={props.disabled} directory={props.directory} agents={props.agents} variables={variables()} onChange={edit} onEditCode={props.onEditCode}
                startID={graph().nodes.find(candidate => candidate.kind === "start")?.id}
                variableLabel={reference => {
                  const [id, ...path] = reference.split(".")
                  const upstream = id === "task" ? graph().nodes.find(node => node.kind === "start") : node(id)
                  const label = upstream?.config?.fields?.find(field => field.name === path[0])?.label
                  return [upstream?.title ?? (id === "task" ? w("start") : id), ...(label ? [label, ...path.slice(1)] : path)].join(" / ")
                }}
                iterationOutputs={(props.value.scopes?.[item().id]?.nodes ?? []).flatMap((node) => [
                  node.id, ...(node.config?.fields ?? []).map((field) => node.id + "." + field.name),
                  ...Object.keys(node.kind === "output" ? node.config?.references ?? {} : {}).map((name) => node.id + "." + name),
                ])}
                onSubflow={() => {
                  set({ path: [...state.path, item().id], editScope: undefined, selected: "", marked: [], edge: undefined, connecting: undefined, menu: false })
                  requestAnimationFrame(fit)
                }} />
              <Show when={item().kind !== "output"}>
                <section class="wb-http-next">
                  <h3>{w("nextStep")}</h3>
                  <div class="wb-next-chain">
                    <span class="wb-next-origin" aria-hidden="true">
                      <span class="wb-node-symbol" data-kind={item().kind}><WorkflowIcon name={item().kind} /></span>
                    </span>
                    <div class="wb-next-rows">
                      <For each={graph().edges.filter(edge => edge.source === item().id)}>
                        {edge => <Show when={node(edge.target)}>{target =>
                          <button type="button" class="wb-next-target" onClick={() => set("selected", edge.target)}>
                            <span class="wb-node-symbol" data-kind={target().kind}><WorkflowIcon name={target().kind} /></span>
                            <span>{target().title}{edge.branch === "error" ? " · " + w("errorPort") : ""}</span>
                          </button>
                        }</Show>}
                      </For>
                      <For each={workflowPorts(item())}>{port => (
                        <button type="button" class="wb-next-add" onClick={() => menu({ id: item().id, branch: port.id })}>
                          <Icon name="plus" /> {t("addNode")}{port.id ? " · " + portText(port) : ""}
                        </button>
                      )}</For>
                    </div>
                  </div>
                </section>
              </Show>
              <Show when={item().kind !== "start"}>
                <details class="wb-predecessors wb-inspector-section">
                  <summary>{t("inputs")}</summary>
                  <div class="wb-inspector-section-body wb-predecessors-list">
                    <For each={graph().nodes.filter((node) => node.id !== item().id && node.kind !== "output")}>
                      {(node) => <For each={workflowPorts(node)}>{(port) => (
                        <label>
                          <input type="checkbox" checked={graph().edges.some((edge) =>
                            edge.source === node.id && edge.target === item().id && edge.branch === port.id)}
                            onChange={(event) => {
                              if (event.currentTarget.checked) event.currentTarget.checked = link(node.id, item().id, port.id)
                              else disconnect({ source: node.id, target: item().id, branch: port.id })
                            }} />
                          <span>{node.title} {port.id ? `· ${portText(port)}` : ""}</span>
                        </label>
                      )}</For>}
                    </For>
                  </div>
                </details>
              </Show>
              <Show when={state.error}><p class="wb-help" data-error="true" role="alert">{state.error}</p></Show>
              <Show when={item().kind !== "start"}>
                <button type="button" class="wb-remove-node" onClick={() => remove(new Set([item().id]))}>{t("removeNode")}</button>
              </Show>
            </fieldset>
            </div>
          </aside>
        )}
      </Show>
    </div>
  )
}
