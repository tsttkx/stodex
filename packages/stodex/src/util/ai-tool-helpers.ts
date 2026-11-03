// Synchronous tool factories load this module on use. The SDK provides different
// helpers through its CommonJS entry, so keep its original ESM import.
export { dynamicTool, jsonSchema, tool } from "@ai-sdk/provider-utils"
