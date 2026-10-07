import type { SessionMessage } from "@stodex-ai/sdk/v2/client"

// Actual completed Luna read from the AirCoding browser audit, 2026-10-06.
export const pagedReadTool = {
  type: "tool",
  id: "call_MoQ6ufk3fvZkMrHQniMcjmjY",
  name: "read",
  provider: {
    executed: false,
    metadata: {
      openai: {
        itemId: "fc_02076cc77a38e1e6016ac4f74f4f7c87d0a3928375b4be90ca",
      },
    },
  },
  state: {
    status: "completed",
    input: {
      path: "packages/app/src/components/terminal.tsx",
      offset: 510,
      limit: 60,
    },
    content: [],
    outputPaths: [],
    structured: {
      type: "text-page",
      content:
        '          if (disposed) return\n          if (await gone()) {\n            if (disposed) return\n            fail(err)\n            return\n          }\n          if (disposed) return\n          tries += 1\n          open()\n        }, ms)\n      }\n\n      const open = async () => {\n        if (disposed) return\n        drop?.()\n\n        const ticket = await connectToken().catch((err) => {\n          fail(err)\n          return undefined\n        })\n        if (once.value) return\n        if (disposed) return\n\n        const socket = new WebSocket(\n          terminalWebSocketURL({\n            url,\n            id,\n            directory,\n            cursor: seek,\n            ticket,\n            sameOrigin,\n            username,\n            password,\n            authToken: server.current?.type === "http" ? server.current.authToken : false,\n          }),\n        )\n        socket.binaryType = "arraybuffer"\n        ws = socket\n\n        const handleOpen = () => {\n          if (disposed) return\n          tries = 0\n          local.onConnect?.()\n          scheduleSize(t.cols, t.rows)\n        }\n\n        const handleMessage = (event: MessageEvent) => {\n          if (disposed) return\n          if (event.data instanceof ArrayBuffer) {\n            const bytes = new Uint8Array(event.data)\n            if (bytes[0] !== 0) return\n            const json = decoder.decode(bytes.subarray(1))\n            try {\n              const meta = JSON.parse(json) as { cursor?: unknown }\n              const next = meta?.cursor\n              if (typeof next === "number" && Number.isSafeInteger(next) && next >= 0) {\n                cursor = next\n                seek = next\n              }\n            } catch (err) {',
      mime: "application/octet-stream",
      offset: 510,
      truncated: true,
      next: 570,
    },
  },
  time: {
    created: 1791293265104,
    ran: 1791293265443,
    completed: 1791293266922,
  },
} satisfies Extract<SessionMessage, { type: "assistant" }>["content"][number]
// Actual native async Task from the AirCoding Luna audit; the child session is agentId.
export const asyncTaskTool = {
  type: "tool",
  id: "call_piqXg5oHv7kSjmgNsKvZnVXA",
  name: "task",
  provider: {
    executed: false,
    metadata: {
      openai: {
        itemId: "fc_01e41caa4872cbdf016ac5015e8e8487d08412a387ee1c4003",
      },
    },
  },
  state: {
    status: "completed",
    input: {
      description: "审查认证 URL 修复",
      subagent_type: "general",
      prompt:
        "执行强制审查，不修改任何文件，也不要运行测试。审查当前工作区中 packages/app/src/utils/base64.ts、server.ts、terminal-websocket-url.ts 及对应 server.test.ts、terminal-websocket-url.test.ts。按三层报告：1) code-to-design 逐函数对照用户要求：UTF-8/emoji 用户名密码、密码冒号可还原，HTTP SDK Basic Authorization 与 WebSocket auth_token 字节一致，反向代理路径/尾斜杠，清理旧 query/hash/userinfo，pty id 单一路径段，保留 directory/cursor，ticket 优先，sameOrigin 行为；2) 静态安全/正确性/边界审查；3) 测试覆盖审查，注意已知真实工具结果为指定5文件36项通过、隔离验收4项通过，不要重复执行测试。只报告具体 findings（含文件和行号）或明确无发现，并列出残余风险。",
    },
    content: [
      {
        type: "text",
        text: "Async agent launched successfully.\nagentId: ses_eee72a2d4ffe84SBs5hF6IRUv6 (internal ID - do not mention to user. Use SendMessage with to: 'ses_eee72a2d4ffe84SBs5hF6IRUv6' to continue this agent, or TaskStop with task_id: 'ses_eee72a2d4ffe84SBs5hF6IRUv6' to stop it.)\nThe agent is working in the background. You will be notified automatically when it completes.\nDo not duplicate this agent's work — avoid working with the same files or topics it is using. Continue with other work or respond to the user instead.",
      },
    ],
    outputPaths: [],
    structured: {
      status: "async_launched",
      ordinary: true,
      taskID: "task_msg_1118d5d2b002BwjoC3arv2IDNo",
      agentId: "ses_eee72a2d4ffe84SBs5hF6IRUv6",
      inputID: "msg_1118d5d2b0037teo6R765qyf5M",
      description: "审查认证 URL 修复",
      prompt:
        "执行强制审查，不修改任何文件，也不要运行测试。审查当前工作区中 packages/app/src/utils/base64.ts、server.ts、terminal-websocket-url.ts 及对应 server.test.ts、terminal-websocket-url.test.ts。按三层报告：1) code-to-design 逐函数对照用户要求：UTF-8/emoji 用户名密码、密码冒号可还原，HTTP SDK Basic Authorization 与 WebSocket auth_token 字节一致，反向代理路径/尾斜杠，清理旧 query/hash/userinfo，pty id 单一路径段，保留 directory/cursor，ticket 优先，sameOrigin 行为；2) 静态安全/正确性/边界审查；3) 测试覆盖审查，注意已知真实工具结果为指定5文件36项通过、隔离验收4项通过，不要重复执行测试。只报告具体 findings（含文件和行号）或明确无发现，并列出残余风险。",
      outputFile: "task:task_msg_1118d5d2b002BwjoC3arv2IDNo",
      canReadOutputFile: false,
    },
  },
  time: {
    created: 1791295838507,
    ran: 1791295838905,
    completed: 1791295839589,
  },
} satisfies Extract<SessionMessage, { type: "assistant" }>["content"][number]
