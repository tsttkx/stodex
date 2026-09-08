if (process.env.CLAUDE_CODE_MCP_SERVER_NAME === "invalid-headers") {
  process.stdout.write("[]")
  process.exit(0)
}

process.stdout.write(
  JSON.stringify({
    "x-helper-server": process.env.CLAUDE_CODE_MCP_SERVER_NAME,
    "x-helper-url": process.env.CLAUDE_CODE_MCP_SERVER_URL,
    "x-header-source": "dynamic",
  }),
)
