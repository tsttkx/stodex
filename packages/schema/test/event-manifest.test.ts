import { describe, expect, test } from "bun:test"
import { FileSystem, Integration, Permission, Project, Reference, Session, TaskList, Workspace } from "../src"
import { EventManifest } from "../src/event-manifest"
import { IdeEvent } from "../src/ide-event"
import { SessionEvent } from "../src/session-event"
import { SessionTodo } from "../src/session-todo"
import { SessionV1 } from "../src/session-v1"
import { WorkspaceEvent } from "../src/workspace-event"

describe("public event manifest", () => {
  test("owns the complete public event surface", () => {
    expect(EventManifest.ServerDefinitions.length).toBe(73)
    expect(EventManifest.Definitions.length).toBe(105)
    expect(SessionV1.Event.Definitions).toEqual([
      SessionV1.Event.Created,
      SessionV1.Event.Updated,
      SessionV1.Event.Deleted,
      SessionV1.Event.MessageUpdated,
      SessionV1.Event.MessageRemoved,
      SessionV1.Event.PartUpdated,
      SessionV1.Event.PartRemoved,
      SessionV1.Event.PartDelta,
      SessionV1.Event.Diff,
      SessionV1.Event.Error,
    ])
    expect(EventManifest.Latest.size).toBe(105)
    expect(EventManifest.Durable.size).toBe(45)
  })

  test("uses canonical definitions for current public events", () => {
    expect(Session.Event).toBe(SessionEvent)
    expect(Session.Event.Definitions).toBe(SessionEvent.Definitions)
    expect(Workspace.Event).toBe(WorkspaceEvent)
    expect(Workspace.Event.Definitions).toBe(WorkspaceEvent.Definitions)
    expect(EventManifest.Latest.get("session.next.step.ended")).toBe(SessionEvent.Step.Ended)
    expect(EventManifest.Latest.get("todo.updated")).toBe(SessionTodo.Event.Updated)
    expect(EventManifest.Latest.get("task.list.updated")).toBe(TaskList.Updated)
    expect(EventManifest.ServerDefinitions).toContain(TaskList.Updated)
    expect(EventManifest.Durable.has("task.list.updated.1")).toBe(false)
    expect(EventManifest.Latest.get("project.updated")).toBe(Project.Event.Updated)
    expect(Project.Event.Definitions).toEqual([Project.Event.Updated])
    expect(FileSystem.Event.Definitions).toEqual([FileSystem.Event.Edited])
    expect(Integration.Event.Definitions).toEqual([Integration.Event.Updated, Integration.Event.ConnectionUpdated])
    expect(Permission.Event.Definitions).toEqual([Permission.Event.Asked, Permission.Event.Replied])
    expect(Reference.Event.Definitions).toEqual([Reference.Event.Updated])
    expect(EventManifest.Latest.has("ide.installed")).toBe(false)
    expect(IdeEvent.Definitions).toEqual([IdeEvent.Installed])
    const legacyDelta = EventManifest.Definitions.indexOf(SessionV1.Event.PartDelta)
    expect(EventManifest.Definitions.slice(legacyDelta, legacyDelta + 3)).toEqual([
      SessionV1.Event.PartDelta,
      SessionV1.Event.Diff,
      SessionV1.Event.Error,
    ])
    expect(EventManifest.Durable.has("session.next.step.ended.1")).toBe(false)
    expect(EventManifest.Durable.get("session.next.step.ended.2")).toBe(SessionEvent.Step.Ended)
  })

  test("includes durable collaboration and compaction outcomes in both public inventories", () => {
    for (const definition of [
      SessionEvent.MessageCopied,
      SessionEvent.PromptDecided,
      SessionEvent.AgentTask.Reserved,
      SessionEvent.AgentTask.Claimed,
      SessionEvent.AgentTask.Settled,
      SessionEvent.AgentTask.DeliveryFailed,
      SessionEvent.Compaction.Failed,
    ]) {
      expect(EventManifest.ServerDefinitions).toContain(definition)
      expect(EventManifest.Latest.get(definition.type)).toBe(definition)
      expect(definition.durable).toBeDefined()
      expect(EventManifest.Durable.get(`${definition.type}.${definition.durable?.version}`)).toBe(definition)
    }
  })

  test("keeps V1 message events in compatibility inventories only", () => {
    for (const definition of [
      SessionV1.Event.MessageUpdated,
      SessionV1.Event.MessageRemoved,
      SessionV1.Event.PartUpdated,
      SessionV1.Event.PartRemoved,
      SessionV1.Event.PartDelta,
    ]) {
      expect(EventManifest.ServerDefinitions.map((event) => event.type)).not.toContain(definition.type)
      expect(EventManifest.Latest.get(definition.type)).toBe(definition)
    }
    expect(EventManifest.ServerDefinitions).toContain(SessionV1.Event.Created)
    expect(EventManifest.ServerDefinitions).toContain(SessionV1.Event.Updated)
    expect(EventManifest.ServerDefinitions).toContain(SessionV1.Event.Deleted)
  })
})
