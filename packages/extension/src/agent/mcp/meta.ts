/** What the extension needs of the MCP server before (or without) loading it: no SDK, no Zod (CONTRACTS §26.11). */
import { randomBytes } from 'crypto';

export const MCP_PATH = '/mcp';
export const DEFAULT_MCP_PORT = 47823;

export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}
