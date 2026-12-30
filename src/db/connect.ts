import sql from 'mssql';
import { getPool } from './pool.js';

/**
 * Forgives the usual paste mistakes: leading '=', surrounding quotes and ';1433;' in place of
 * ',1433;'.
 */
export function cleanConnectionString(connStr: string): string {
  return String(connStr)
    .trim()
    .replace(/^=+\s*/, '')
    .replace(/^"(.*)"$/, '$1')
    .replace(/^'(.*)'$/, '$1')
    .replace(/;(\d+);/, ',$1;');
}

/** Turns "key=value;" pairs into an mssql config object. */
export function parseConnectionString(connStr: string): sql.config {
  const parts = connStr.split(';').map((p) => p.trim()).filter(Boolean);
  const map: Record<string, string> = {};
  for (const p of parts) {
    const idx = p.indexOf('=');
    if (idx === -1) continue;
    map[p.slice(0, idx).trim().toLowerCase()] = p.slice(idx + 1).trim();
  }

  // A bare first part ("tcp:host,1433") is the server. A "key=value" first part is not: taking
  // it as one could put a password into the server name, and from there into the logs.
  let server = map['server'] || (parts[0] && !parts[0].includes('=') ? parts[0] : '');
  server = server.replace(/^["'\s]+|["'\s]+$/g, '').replace(/^tcp:(\/\/)?/i, '');

  let port: number | undefined;
  const hostAndPort = server.match(/([^,:]+)[,:](\d+)/);
  if (hostAndPort) {
    server = hostAndPort[1];
    port = Number(hostAndPort[2]);
  }

  const config: sql.config = {
    server: server.trim(),
    options: {
      encrypt: (map['encrypt'] || '').toLowerCase() === 'true',
      trustServerCertificate: (map['trustservercertificate'] || '').toLowerCase() === 'true',
    },
  };
  const user = map['user id'] || map['uid'] || map['username'] || map['user'];
  const password = map['password'] || map['pwd'];
  const database = map['database'] || map['initial catalog'];
  if (port) config.port = port;
  if (user) config.user = user;
  if (password) config.password = password;
  if (database) config.database = database;
  return config;
}

/**
 * The shared pool for a connection string. If mssql cannot use the string as written, retries
 * with the parsed config. Error messages never include any part of the string.
 */
export async function connect(connStr: string): Promise<sql.ConnectionPool> {
  const cleaned = cleanConnectionString(connStr);
  try {
    return await getPool(cleaned);
  } catch {
    const config = parseConnectionString(cleaned);
    if (!config.server) {
      throw new Error('Failed to connect: no server found in the connection string. It must include Server=...');
    }
    console.error('Raw connect failed; retrying with parsed config', {
      server: config.server,
      port: config.port,
      database: config.database,
    });
    return getPool(config);
  }
}
