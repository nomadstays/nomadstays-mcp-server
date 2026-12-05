import { timingSafeEqual, createHash } from 'node:crypto';

// Messages that look like infrastructure internals (hostnames, SQL, stack frames) are never
// returned to callers; they are logged server-side instead.
const INTERNALS_PATTERN = /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|\bat\s+\S+\s+\(|node_modules|Invalid object name|Incorrect syntax|Login failed|SqlError|mssql|tedious|ConnectionError|RequestError|Cannot open database|server was not found|password=|Server=|Data Source|https?:\/\/(?!(www\.)?nomadstays\.com)/i;

/**
 * Builds the Error thrown from a tool wrapper. Details are logged server-side.
 * - passThroughValidation=false (direct DB wrappers): caller only sees a generic message.
 * - passThroughValidation=true (calls to the Nomad Stays API): user-actionable validation text
 *   is kept, unless it looks like it contains internals.
 */
export function toSafeToolError(label: string, err: unknown, passThroughValidation: boolean): Error {
  const raw = (err as any)?.message ?? String(err);
  console.error(`[tool-error] ${label}:`, (err as any)?.stack ?? raw);
  if (passThroughValidation && typeof raw === 'string' && raw.length > 0 && raw.length <= 500 && !INTERNALS_PATTERN.test(raw)) {
    return new Error(`${label}: ${raw}`);
  }
  return new Error(`${label}. Please try again later or contact support if it continues.`);
}

/** Constant-time string equality (hashes first so length differences do not leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
