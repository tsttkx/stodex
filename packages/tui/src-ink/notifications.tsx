import { Box, Text } from "@anthropic/ink"
import type { TextProps } from "@anthropic/ink"
import React, { useCallback, useContext, useEffect } from "react"
import type { ReactNode } from "react"
import { AppStoreContext, useAppState } from "./state"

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

// Claude keeps one active footer notification timeout process-wide. Multiple
// callers of useNotifications therefore share interruption and queue semantics.
let currentTimeoutId: ReturnType<typeof setTimeout> | null = null

export function useNotifications(): {
  addNotification: AddNotificationFn
  removeNotification: RemoveNotificationFn
} {
  const store = useContext(AppStoreContext)
  const setAppState = store?.setState

  const processQueue = useCallback(() => {
    if (!setAppState) return
    setAppState((previous) => {
      const next = getNext(previous.notifications.queue)
      if (previous.notifications.current !== null || !next) return previous
      currentTimeoutId = setTimeout(
        (setState, nextKey, process) => {
          currentTimeoutId = null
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
  }, [setAppState])

  const addNotification = useCallback<AddNotificationFn>(
    (notification) => {
      if (!setAppState) return
      if (notification.priority === "immediate") {
        if (currentTimeoutId) {
          clearTimeout(currentTimeoutId)
          currentTimeoutId = null
        }
        currentTimeoutId = setTimeout(
          (setState, immediate, process) => {
            currentTimeoutId = null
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
            if (currentTimeoutId) {
              clearTimeout(currentTimeoutId)
              currentTimeoutId = null
            }
            currentTimeoutId = setTimeout(
              (setState, foldedKey, process) => {
                currentTimeoutId = null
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
        if (invalidatesCurrent && currentTimeoutId) {
          clearTimeout(currentTimeoutId)
          currentTimeoutId = null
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
    [processQueue, setAppState],
  )

  const removeNotification = useCallback<RemoveNotificationFn>(
    (key) => {
      if (!setAppState) return
      setAppState((previous) => {
        const isCurrent = previous.notifications.current?.key === key
        const inQueue = previous.notifications.queue.some((notification) => notification.key === key)
        if (!isCurrent && !inQueue) return previous
        if (isCurrent && currentTimeoutId) {
          clearTimeout(currentTimeoutId)
          currentTimeoutId = null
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
    [processQueue, setAppState],
  )

  useEffect(() => {
    if ((store?.getState()?.notifications.queue.length ?? 0) > 0) processQueue()
  }, [processQueue, store])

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

export function PromptInputNotifications() {
  const notification = useAppState((state) => state.notifications.current)
  if (!notification) return null
  return (
    <Box flexShrink={1} overflow="hidden">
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
