import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

const WS_CONNECTING = 0
const WS_OPEN = 1

export class WebSocketTransport implements Transport {
  private started = false
  private closed = false
  private cancelStart?: () => void

  constructor(private socket: WebSocket) {
    this.socket.addEventListener("message", this.onMessage)
    this.socket.addEventListener("error", this.onError)
    this.socket.addEventListener("close", this.onClose)
  }

  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void

  private onMessage = (event: MessageEvent) => {
    try {
      this.onmessage?.(
        JSONRPCMessageSchema.parse(
          typeof event.data === "string" ? JSON.parse(event.data) : JSON.parse(String(event.data)),
        ),
      )
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private onError = () => {
    this.onerror?.(new Error("WebSocket error"))
  }

  private onClose = () => {
    if (this.closed) return
    this.closed = true
    this.cancelStart?.()
    this.cleanup()
    this.onclose?.()
  }

  private cleanup() {
    this.socket.removeEventListener("message", this.onMessage)
    this.socket.removeEventListener("error", this.onError)
    this.socket.removeEventListener("close", this.onClose)
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("Start can only be called once per transport.")
    this.started = true
    if (!this.closed && this.socket.readyState === WS_CONNECTING) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          this.socket.removeEventListener("open", onOpen)
          this.socket.removeEventListener("error", onError)
          this.cancelStart = undefined
        }
        const onOpen = () => {
          cleanup()
          resolve()
        }
        const onError = () => {
          cleanup()
          reject(new Error("WebSocket error"))
        }
        this.cancelStart = () => {
          cleanup()
          reject(new Error("WebSocket is not open. Cannot start transport."))
        }
        this.socket.addEventListener("open", onOpen)
        this.socket.addEventListener("error", onError)
      })
    }
    if (this.closed || this.socket.readyState !== WS_OPEN)
      throw new Error("WebSocket is not open. Cannot start transport.")
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING) this.socket.close()
    this.onClose()
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed || this.socket.readyState !== WS_OPEN)
      throw new Error("WebSocket is not open. Cannot send message.")
    this.socket.send(JSON.stringify(message))
  }
}
