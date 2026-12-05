// Single allowlist used by the Express app (index.ts) and the fallback shim (httpShim.js).
export const ALLOWED_ORIGINS: readonly string[] = [
  'https://mcp.nomadstays.com',
  'https://dev-mcp.nomadstays.com',
  'https://staging-mcp.nomadstays.com',
  'http://localhost:3000',
  'http://localhost:6274',
];
