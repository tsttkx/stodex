import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

const WS_CONNECTING = 0
const WS_OPEN = 1

export class WebSocketTransport implements Transport {
  private started = false
  private opened: Promise<void>

  constructor(private socket: WebSocket) {
    this.opened = new Promise((resolve, reject) => {
      if (this.socket.readyState === WS_OPEN) {
        resolve()
        return
      }
      const onOpen = () => {
        this.socket.removeEventListener("open", onOpen)
        this.socket.removeEventListener("error", onError)
        resolve()
      }
      const onError = (event: Event) => {
        this.socket.removeEventListener("open", onOpen)
        this.socket.removeEventListener("error", onError)
        reject(event)
      }
      this.socket.addEventListener("open", onOpen)
      this.socket.addEventListener("error", onError)
    })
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
    this.onclose?.()
    this.cleanup()
  }

  private cleanup() {
    this.socket.removeEventListener("message", this.onMessage)
    this.socket.removeEventListener("error", this.onError)
    this.socket.removeEventListener("close", this.onClose)
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("Start can only be called once per transport.")
    await this.opened
    if (this.socket.readyState !== WS_OPEN) throw new Error("WebSocket is not open. Cannot start transport.")
    this.started = true
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WS_OPEN || this.socket.readyState === WS_CONNECTING) this.socket.close()
    this.cleanup()
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.socket.readyState !== WS_OPEN) throw new Error("WebSocket is not open. Cannot send message.")
    this.socket.send(JSON.stringify(message))
  }
}
