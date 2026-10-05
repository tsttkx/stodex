import { Database } from "bun:sqlite"

// V2 assistant rows have no legacy parentID. Attribute them to the most recent
// promoted durable input before their start sequence, not to wall-clock timing.
export function readPlanningMainReplies(db: Database, sessionID: string) {
  const modern = db
    .query<
      { id: string; parentID: string; text: string; created: number; completed: number | null },
      [string]
    >("SELECT session_message.id,(SELECT id FROM session_input WHERE session_input.session_id=session_message.session_id AND promoted_seq<session_message.seq ORDER BY promoted_seq DESC LIMIT 1) parentID,json_extract(item.value,'$.text') text,session_message.time_created created,json_extract(session_message.data,'$.time.completed') completed FROM session_message,json_each(session_message.data,'$.content') item WHERE session_message.session_id=? AND session_message.type='assistant' AND json_extract(session_message.data,'$.finish')='stop' AND json_extract(item.value,'$.type')='text' ORDER BY session_message.seq DESC")
    .all(sessionID)
  const legacy = db
    .query<
      { id: string; parentID: string; text: string; created: number; completed: number | null },
      [string]
    >("SELECT message.id,json_extract(message.data,'$.parentID') parentID,json_extract(part.data,'$.text') text,message.time_created created,json_extract(message.data,'$.time.completed') completed FROM message JOIN part ON part.message_id=message.id WHERE message.session_id=? AND json_extract(message.data,'$.role')='assistant' AND json_extract(message.data,'$.finish')='stop' AND json_extract(part.data,'$.type')='text' ORDER BY message.time_created DESC")
    .all(sessionID)
  return [...modern, ...legacy.filter((row) => !modern.some((item) => item.id === row.id))]
}
