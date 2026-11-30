import sql from 'mssql';

/**
 * One shared connection pool per connection string.
 *
 * Every query function used to call sql.connect() and then pool.close() in a finally block.
 * sql.connect() hands every caller the same global pool, so the first call to finish closed
 * the pool under every overlapping call and those failed with "Connection is closed".
 * Callers must NOT close the pool: it lives for the life of the process and is rebuilt
 * here if it errors or drops.
 */
const pools = new Map<string, Promise<sql.ConnectionPool>>();

function createPool(key: string, config: string | sql.config): Promise<sql.ConnectionPool> {
  const pool = new sql.ConnectionPool(config as any);
  const forget = () => {
    if (pools.get(key) === promise) pools.delete(key);
  };
  // An unhandled 'error' event would crash the process; forget the pool and rebuild on next use.
  pool.on('error', (err: unknown) => {
    console.error('Database pool error; it will be recreated on next use:', err);
    forget();
  });
  const promise: Promise<sql.ConnectionPool> = pool.connect().catch((err: unknown) => {
    forget();
    throw err;
  });
  pools.set(key, promise);
  return promise;
}

export async function getPool(config: string | sql.config): Promise<sql.ConnectionPool> {
  const key = typeof config === 'string' ? config : JSON.stringify(config);
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = pools.get(key);
    const promise = existing ?? createPool(key, config);
    const pool = await promise;
    if (pool.connected) return pool;
    // The pool was closed or lost its connection: drop it and build a fresh one.
    if (pools.get(key) === promise) pools.delete(key);
    try { await pool.close(); } catch { /* ignore */ }
  }
  throw new Error('Failed to obtain a database connection pool');
}
