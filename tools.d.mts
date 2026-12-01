// Types for tools.mjs, for the hosted connector in the main app
// (src/app/api/mcp/route.ts), which is TypeScript.

export function registerTools(
  // The MCP SDK's McpServer; left loose so this file needs no imports.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  server: any,
  deps: {
    // The caller's own zod, so schemas match the copy its MCP SDK uses.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    z: any;
    /** One authenticated call to PairHarbor's HTTP API: parsed JSON, or throws. */
    api: (path: string, init?: RequestInit) => Promise<unknown>;
  }
): void;
