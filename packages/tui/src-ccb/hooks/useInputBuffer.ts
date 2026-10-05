import { useCallback, useEffect, useRef, useState } from "react"
import { isDeepStrictEqual } from "node:util"
import type { PastedContent } from "../utils/config.js"

export type BufferEntry = {
  text: string
  cursorOffset: number
  pastedContents: Record<number, PastedContent>
  timestamp: number
  mode?: "prompt" | "bash"
}

export type UseInputBufferProps = {
  maxBufferSize: number
  debounceMs: number
}

export type UseInputBufferResult = {
  pushToBuffer: (
    text: string,
    cursorOffset: number,
    pastedContents?: Record<number, PastedContent>,
    mode?: BufferEntry["mode"],
  ) => void
  undo: () => BufferEntry | undefined
  canUndo: boolean
  clearBuffer: () => void
}

export function useInputBuffer({ maxBufferSize, debounceMs }: UseInputBufferProps): UseInputBufferResult {
  // Callers save the state before an edit. Undo consumes that last snapshot.
  const buffer = useRef<BufferEntry[]>([])
  const [size, setSize] = useState(0)
  const lastPushTime = useRef(0)
  const pending = useRef<BufferEntry | undefined>(undefined)
  const pendingPush = useRef<ReturnType<typeof setTimeout> | null>(null)

  const commit = useCallback(
    (entry: BufferEntry) => {
      const last = buffer.current.at(-1)
      if (
        last &&
        last.text === entry.text &&
        last.cursorOffset === entry.cursorOffset &&
        last.mode === entry.mode &&
        isDeepStrictEqual(last.pastedContents, entry.pastedContents)
      )
        return
      buffer.current.push(entry)
      if (buffer.current.length > maxBufferSize) {
        buffer.current.splice(0, buffer.current.length - Math.max(0, maxBufferSize))
      }
      setSize(buffer.current.length)
    },
    [maxBufferSize],
  )

  const pushToBuffer = useCallback(
    (
      text: string,
      cursorOffset: number,
      pastedContents: Record<number, PastedContent> = {},
      mode?: BufferEntry["mode"],
    ) => {
      if (pendingPush.current) clearTimeout(pendingPush.current)
      pendingPush.current = null
      pending.current = undefined
      const entry = { text, cursorOffset, pastedContents, mode, timestamp: Date.now() }
      if (entry.timestamp - lastPushTime.current < debounceMs) {
        pending.current = entry
        pendingPush.current = setTimeout(() => {
          pendingPush.current = null
          pending.current = undefined
          lastPushTime.current = Date.now()
          commit(entry)
        }, debounceMs)
        return
      }
      lastPushTime.current = entry.timestamp
      commit(entry)
    },
    [commit, debounceMs],
  )

  const undo = useCallback(() => {
    if (pendingPush.current) clearTimeout(pendingPush.current)
    pendingPush.current = null
    if (pending.current) commit(pending.current)
    pending.current = undefined
    lastPushTime.current = 0
    const entry = buffer.current.pop()
    setSize(buffer.current.length)
    return entry
  }, [commit])

  const clearBuffer = useCallback(() => {
    if (pendingPush.current) clearTimeout(pendingPush.current)
    pendingPush.current = null
    pending.current = undefined
    buffer.current = []
    lastPushTime.current = 0
    setSize(0)
  }, [])

  useEffect(
    () => () => {
      if (pendingPush.current) clearTimeout(pendingPush.current)
    },
    [],
  )

  return { pushToBuffer, undo, canUndo: size > 0, clearBuffer }
}
