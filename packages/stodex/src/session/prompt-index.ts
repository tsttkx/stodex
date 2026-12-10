import type { Database } from "@stodex-ai/core/database/database"
import { conversationNotification } from "@stodex-ai/schema/task-notification-display"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { MessageID } from "./schema"
import type { Session } from "./session"

type Part = { id: string; type: string; text?: string; filename?: string; mime?: string; synthetic?: boolean; ignored?: boolean }
type Row = { id: MessageID; created: number; seq: number | null; parts: string; metadata: string | null }

export const readPromptIndex = Effect.fn("Session.readPromptIndex")(function* (
  db: Database.Interface["db"], session: Session.Info, messageID?: MessageID,
) {
  const id = session.id
  // One snapshot of both formats. Native rows supersede even a now-hidden legacy prompt
  // with the same id. Never select tool results, file URLs, or assistant bodies for the index.
  const rows = yield* db.all<Row>(sql`
    select n.id, coalesce(json_extract(n.data, '$.time.created'), n.time_created) as created, n.seq,
      json_extract(n.data, '$.metadata') as metadata,
      json_insert(coalesce((select json_group_array(json_object(
          'id', n.id || ':file:' || f.key, 'type', 'file',
          'filename', json_extract(f.value, '$.name'), 'mime', json_extract(f.value, '$.mime')
        )) from json_each(n.data, '$.files') f), '[]'), '$[#]', json_object(
          'id', n.id || case when n.type = 'shell' then ':command' else ':text' end,
          'type', 'text', 'text', case when n.type = 'shell' then substr(json_extract(n.data, '$.command'),1,1000)
            else case when (n.id glob 'msg_task_notification_*' or n.id glob 'msg_monitor_*' or n.id glob 'msg_workflow_notification_*'
                or json_type(n.data,'$.metadata.origin') = 'object') and substr(ltrim(json_extract(n.data, '$.text')),1,1) = '<'
              then json_extract(n.data, '$.text') else substr(json_extract(n.data, '$.text'),1,1000) end end
      )) as parts
    from session_message n where n.session_id = ${id} ${messageID ? sql`and n.id = ${messageID}` : sql.empty()}
      and (n.type in ('user','shell') or (n.type = 'synthetic'
        and json_extract(n.data, '$.metadata.displayRole') = 'user'
        and (json_extract(n.data, '$.metadata.memoryCommandOutput') = 1 or json_extract(n.data, '$.metadata.taskNotification') = 1)))
      and not (n.id glob 'msg_workflow_notification_*' and n.type = 'user'
        and coalesce(json_extract(n.data, '$.metadata.workflowInteractionNotification'),0) = 1
        and coalesce(json_extract(n.data, '$.metadata.workflowNotification'),0) = 1
        and coalesce(json_extract(n.data, '$.metadata.taskNotification'),0) = 1
        and coalesce(json_extract(n.data, '$.metadata.origin.kind'),'') = 'task-notification')
    union all
    select m.id, coalesce(json_extract(m.data, '$.time.created'), m.time_created), null, null,
      (select json_group_array(json_object('id', p.id, 'type', json_extract(p.data, '$.type'),
          'text', case when json_extract(p.data,'$.type') = 'text' then
            case when (m.id glob 'msg_task_notification_*' or m.id glob 'msg_monitor_*' or m.id glob 'msg_workflow_notification_*'
                or json_type(p.data,'$.metadata.origin') = 'object') and substr(ltrim(json_extract(p.data,'$.text')),1,1) = '<' then json_extract(p.data,'$.text')
            else substr(json_extract(p.data,'$.text'),1,1000) end end,
          'metadata', json_extract(p.data,'$.metadata'), 'mime', json_extract(p.data,'$.mime'),
          'filename', json_extract(p.data,'$.filename'), 'ignored', json_extract(p.data,'$.ignored'),
          'synthetic', json_extract(p.data,'$.synthetic')) order by p.id)
        from part p where p.message_id = m.id and p.session_id = m.session_id)
    from message m where m.session_id = ${id} ${messageID ? sql`and m.id = ${messageID}` : sql.empty()}
      and json_extract(m.data,'$.role') = 'user'
      and not exists(select 1 from session_message n where n.id = m.id and n.session_id = m.session_id)
    order by 2, 1`).pipe(Effect.orDie)
  const revert = session.revert
  const hidden = new Set<string>(revert?.messageIDs)
  const hiddenParts = new Set<string>(revert?.partIDs)
  const boundary = revert && !revert.messageIDs ? (yield* db.all<{ created: number }>(sql`
    select coalesce(json_extract(data,'$.time.created'),time_created) as created from session_message where session_id=${id} and id=${revert.messageID}
    union all select coalesce(json_extract(data,'$.time.created'),time_created) from message where session_id=${id} and id=${revert.messageID} limit 1`).pipe(Effect.orDie))[0] : undefined
  const isHidden = (key: string, created: number) => {
    if (!revert || revert.messageIDs) return hidden.has(key)
    if (key === revert.messageID) return !revert.partID && revert.boundary !== "after"
    return boundary && created !== boundary.created ? created > boundary.created : key > revert.messageID
  }
  const prompts = rows.flatMap(row => {
    if (isHidden(row.id, row.created)) return []
    const parts: (Part & { metadata?: Record<string, unknown> })[] = JSON.parse(row.parts)
    // The native projection puts the text before its file attachments.
    if (row.seq !== null && parts.length > 1) parts.unshift(parts.pop()!)
    const cutoff = !revert?.partIDs && row.id === revert?.messageID ? parts.findIndex(p => p.id === revert.partID) : -1
    const visible = parts.filter((p, i) => !hiddenParts.has(p.id) && (cutoff < 0 || i < cutoff))
    if (visible.length === 1 && visible[0].type === "text" && conversationNotification(row.id, {
      id: visible[0].id, text: visible[0].text ?? "", metadata: row.metadata ? JSON.parse(row.metadata) : visible[0].metadata,
    })) return []
    const display = visible.filter(p => p.type === "file" || p.type === "text" && !p.synthetic && !p.ignored)
    if (!display.length) return []
    const text = display.find(p => p.type === "text")?.text ?? ""
    const files = display.filter(p => p.type === "file" && p.filename)
      .map(p => p.mime?.startsWith("image/") ? `[image:${p.filename}]` : p.filename)
    return [{ id: row.id, created: row.created, label: [text, ...files].filter(Boolean).join(" ").replace(/\s+/g," ").trim().slice(0,1000), seq: row.seq }]
  })
  const selected = messageID && prompts[0]
  const replies = selected ? yield* promptExcerpts(db, session, selected) : []
  const excerpt = replies.find(p => !isHidden(p.id, p.created) && !hiddenParts.has(p.partID)
    && !p.pastCutoff)?.text
  return { prompts: prompts.map(p => ({
    id: p.id, created: p.created, label: p.label, ...(excerpt ? { excerpt } : {}),
  })) }
})

// Preview only the selected turn. Walking json_each over every assistant on entry
// would make navigation cost proportional to all the embedded tool payloads.
function promptExcerpts(db: Database.Interface["db"], session: Session.Info, prompt: { id: string; seq: number | null }) {
  const id = session.id
  const boundary = session.revert?.partID && !session.revert.partIDs ? session.revert : undefined
  return db.all<{ id: string; created: number; partID: string; text: string; pastCutoff: number }>(sql`
    select n.id, coalesce(json_extract(n.data,'$.time.created'),n.time_created) as created,
      json_extract(p.value,'$.id') as partID, substr(trim(json_extract(p.value,'$.text')),1,1000) as text,
      p.key as ordinal, ${boundary ? sql`n.id = ${boundary.messageID} and p.key >= (
        select b.key from json_each(n.data,'$.content') b where json_extract(b.value,'$.id')=${boundary.partID})` : sql`0`} as pastCutoff
    from session_message n, json_each(n.data,'$.content') p
    where n.session_id=${id} and n.seq > ${prompt.seq} and n.seq < coalesce((
      select min(s.seq) from session_message s where s.session_id=${id} and s.seq > ${prompt.seq}
        and (s.type in ('user','shell') or (s.type='synthetic' and json_extract(s.data,'$.metadata.displayRole')='user'))
    ),9223372036854775807) and n.type='assistant' and json_extract(p.value,'$.type')='text'
      and length(trim(json_extract(p.value,'$.text')))>0
    union all
    select m.id, coalesce(json_extract(m.data,'$.time.created'),m.time_created), p.id,
      substr(trim(json_extract(p.data,'$.text')),1,1000), p.id, ${boundary ? sql`m.id = ${boundary.messageID} and p.id >= ${boundary.partID}
        and exists(select 1 from part b where b.message_id=m.id and b.id=${boundary.partID})` : sql`0`}
    from message m join part p on p.message_id=m.id and p.session_id=m.session_id
    where m.session_id=${id} and json_extract(m.data,'$.parentID')=${prompt.id}
      and not exists(select 1 from session_message n where n.session_id=m.session_id and n.id=m.id)
      and json_extract(p.data,'$.type')='text' and coalesce(json_extract(p.data,'$.synthetic'),0)=0
      and coalesce(json_extract(p.data,'$.ignored'),0)=0 and length(trim(json_extract(p.data,'$.text')))>0
    order by 2, 1, 5`).pipe(Effect.orDie)
}
