import path from 'node:path';

/** Where the app listens for agents. Some MCP clients start servers without XDG_RUNTIME_DIR, so it has a default. */
export const socketPath = (env = process.env) =>
  path.join(env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'ezq/mcp.sock');
