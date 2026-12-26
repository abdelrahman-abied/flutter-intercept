/**
 * CONTRACTS §26.11: the entry of dist/mcp.js, everything that needs the MCP SDK or Zod: the server, the tools' input schemas
 * and their descriptions. The extension loads it after activation. build.mjs points the lazy `import()`s of `./server` and
 * `./schema` in agent/api.ts and agent/mcp/register.ts here; whatever those use must be exported. The sidecar and the CLI
 * bundle the modules themselves.
 */
export { startMcpServer } from './server';
export { parseToolInput, toolDescriptions, toolSchemas } from '../schema';
