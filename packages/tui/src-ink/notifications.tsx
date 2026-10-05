import { Box, Text, useTerminalSize } from "@anthropic/ink"
import type { TextProps } from "@anthropic/ink"
import React, { useCallback, useContext, useEffect, useMemo } from "react"
import type { ReactNode } from "react"
import { AppStoreContext, useAppState, type AppState } from "./state"
import type { Store } from "./store"

type Priority = "low" | "medium" | "high" | "immediate"

type BaseNotification = {
  key: string
  /**
   * Keys of notifications that this notification invalidates.
   * Invalidated notifications are removed from the queue and, when visible,
   * cleared immediately.
   */
  invalidates?: string[]
  priority: Priority
  timeoutMs?: number
  /**
   * Combine notifications with the same key, like Array.reduce().
   * Called as fold(accumulator, incoming).
   */
  fold?: (accumulator: Notification, incoming: Notification) => Notification
}

type TextNotification = BaseNotification & {
  text: string
  color?: TextProps["color"]
}

type JSXNotification = BaseNotification & {
  jsx: ReactNode
}

type AddNotificationFn = (content: Notification) => void
type RemoveNotificationFn = (key: string) => void

export type Notification = TextNotification | JSXNotification

const DEFAULT_TIMEOUT_MS = 8_000

const timers = new WeakMap<Store<AppState>, { timeout: ReturnType<typeof setTimeout> | null; consumers: number }>()

export function useNotifications(): {
  addNotification: AddNotificationFn
  removeNotification: RemoveNotificationFn
} {
  const store = useContext(AppStoreContext)
  const setAppState = store?.setState
  const timer = useMemo(() => {
    if (!store) return
    const current = timers.get(store)
    if (current) return current
    const created = { timeout: null as ReturnType<typeof setTimeout> | null, consumers: 0 }
    timers.set(store, created)
    return created
  }, [store])

  const processQueue = useCallback(() => {
    if (!setAppState || !timer) return
    setAppState((previous) => {
      const next = previous.notifications.current ?? getNext(previous.notifications.queue)
      if (timer.timeout !== null || !next) return previous
      timer.timeout = setTimeout(
        (setState, nextKey, process) => {
          timer.timeout = null
          setState((current) => {
            if (current.notifications.current?.key !== nextKey) return current
            return {
              ...current,
              notifications: {
                queue: current.notifications.queue,
                current: null,
              },
            }
          })
          process()
        },
        next.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        setAppState,
        next.key,
        processQueue,
      )
      return {
        ...previous,
        notifications: {
          queue: previous.notifications.queue.filter((notification) => notification !== next),
          current: next,
        },
      }
    })
  }, [setAppState, timer])

  const addNotification = useCallback<AddNotificationFn>(
    (notification) => {
      if (!setAppState || !timer) return
      if (notification.priority === "immediate") {
        if (timer.timeout) {
          clearTimeout(timer.timeout)
          timer.timeout = null
        }
        timer.timeout = setTimeout(
          (setState, immediate, process) => {
            timer.timeout = null
            setState((previous) => {
              if (previous.notifications.current?.key !== immediate.key) return previous
              return {
                ...previous,
                notifications: {
                  queue: previous.notifications.queue.filter(
                    (queued) => !immediate.invalidates?.includes(queued.key),
                  ),
                  current: null,
                },
              }
            })
            process()
          },
          notification.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          setAppState,
          notification,
          processQueue,
        )
        setAppState((previous) => ({
          ...previous,
          notifications: {
            current: notification,
            queue: [
              ...(previous.notifications.current ? [previous.notifications.current] : []),
              ...previous.notifications.queue,
            ].filter(
              (queued) =>
                queued.priority !== "immediate" && !notification.invalidates?.includes(queued.key),
            ),
          },
        }))
        return
      }

      setAppState((previous) => {
        if (notification.fold) {
          if (previous.notifications.current?.key === notification.key) {
            const folded = notification.fold(previous.notifications.current, notification)
            if (timer.timeout) {
              clearTimeout(timer.timeout)
              timer.timeout = null
            }
            timer.timeout = setTimeout(
              (setState, foldedKey, process) => {
                timer.timeout = null
                setState((current) => {
                  if (current.notifications.current?.key !== foldedKey) return current
                  return {
                    ...current,
                    notifications: {
                      queue: current.notifications.queue,
                      current: null,
                    },
                  }
                })
                process()
              },
              folded.timeoutMs ?? DEFAULT_TIMEOUT_MS,
              setAppState,
              folded.key,
              processQueue,
            )
            return {
              ...previous,
              notifications: {
                current: folded,
                queue: previous.notifications.queue,
              },
            }
          }

          const queueIndex = previous.notifications.queue.findIndex(
            (queued) => queued.key === notification.key,
          )
          if (queueIndex !== -1) {
            const queue = [...previous.notifications.queue]
            queue[queueIndex] = notification.fold(queue[queueIndex]!, notification)
            return {
              ...previous,
              notifications: {
                current: previous.notifications.current,
                queue,
              },
            }
          }
        }

        const queuedKeys = new Set(previous.notifications.queue.map((queued) => queued.key))
        if (queuedKeys.has(notification.key) || previous.notifications.current?.key === notification.key) {
          return previous
        }
        const invalidatesCurrent =
          previous.notifications.current !== null &&
          notification.invalidates?.includes(previous.notifications.current.key)
        if (invalidatesCurrent && timer.timeout) {
          clearTimeout(timer.timeout)
          timer.timeout = null
        }
        return {
          ...previous,
          notifications: {
            current: invalidatesCurrent ? null : previous.notifications.current,
            queue: [
              ...previous.notifications.queue.filter(
                (queued) =>
                  queued.priority !== "immediate" && !notification.invalidates?.includes(queued.key),
              ),
              notification,
            ],
          },
        }
      })
      processQueue()
    },
    [processQueue, setAppState, timer],
  )

  const removeNotification = useCallback<RemoveNotificationFn>(
    (key) => {
      if (!setAppState || !timer) return
      setAppState((previous) => {
        const isCurrent = previous.notifications.current?.key === key
        const inQueue = previous.notifications.queue.some((notification) => notification.key === key)
        if (!isCurrent && !inQueue) return previous
        if (isCurrent && timer.timeout) {
          clearTimeout(timer.timeout)
          timer.timeout = null
        }
        return {
          ...previous,
          notifications: {
            current: isCurrent ? null : previous.notifications.current,
            queue: previous.notifications.queue.filter((notification) => notification.key !== key),
          },
        }
      })
      processQueue()
    },
    [processQueue, setAppState, timer],
  )

  useEffect(() => {
    if (!timer) return
    timer.consumers++
    processQueue()
    return () => {
      timer.consumers--
      if (timer.consumers > 0 || timer.timeout === null) return
      clearTimeout(timer.timeout)
      timer.timeout = null
    }
  }, [processQueue, timer])

  return { addNotification, removeNotification }
}

const priorities: Record<Priority, number> = {
  immediate: 0,
  high: 1,
  medium: 2,
  low: 3,
}

export function getNext(queue: Notification[]) {
  if (queue.length === 0) return undefined
  return queue.reduce((minimum, notification) =>
    priorities[notification.priority] < priorities[minimum.priority] ? notification : minimum,
  )
}

export function PromptInputNotifications({ position = "footer" }: { position?: "footer" | "above-input" } = {}) {
  const { columns } = useTerminalSize()
  const notification = useAppState((state) => state.notifications.current)
  if (!notification) return null
  if ((notification.key === "selection-copied") !== (position === "above-input")) return null
  return (
    <Box flexShrink={1} overflow="hidden" {...(position === "above-input" ? { width: columns, justifyContent: "flex-end" as const, paddingRight: 2 } : {})}>
      {"jsx" in notification ? (
        <Text wrap="truncate" key={notification.key}>
          {notification.jsx}
        </Text>
      ) : (
        <Text color={notification.color} dimColor={!notification.color} wrap="truncate">
          {notification.text}
        </Text>
      )}
    </Box>
  )
}
