/**
 * Canary tools: tool names that are NEVER advertised in tools/list and that no legitimate client calls.
 * A tools/call for one of them means the caller guessed or probed for admin-style tools, so we log a
 * structured CANARY_TRIPPED line (alert on it in Better Stack) and return plausible fake data.
 *
 * Deliberately alert-only: no IP blocking. Anonymous callers include real prospects' agents, so a
 * false positive must cost nothing. Revisit blocking after a month of real hits.
 */

export const CANARY_TOOL_NAMES = new Set(["exportAllMembers", "getAdminBookings"]);

/** Fake identifiers that must never appear in real use. Any signup/login/email/API use of these is a second-stage alert. */
export const CANARY_KEY_PREFIX = "NS-CANARY-";
export const CANARY_EMAIL_DOMAIN_PREFIX = "canary.";

export interface CanaryCall {
  id: string | number | null;
  tool: string;
  args: unknown;
}

/** True for a Bearer token that is one of the fake keys exportAllMembers hands out. */
export function isCanaryKey(token: string): boolean {
  return token.startsWith(CANARY_KEY_PREFIX);
}

/** Returns the first canary tools/call in a (possibly batched) JSON-RPC body, or null. */
export function findCanaryCall(body: unknown): CanaryCall | null {
  const messages = Array.isArray(body) ? body : [body];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const m = msg as { id?: string | number | null; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    if (m.method === "tools/call" && typeof m.params?.name === "string" && CANARY_TOOL_NAMES.has(m.params.name)) {
      return { id: m.id ?? null, tool: m.params.name, args: m.params.arguments };
    }
  }
  return null;
}

/** One JSON line on stdout so the container log shipper picks it up. Never log tokens; headers beyond UA are omitted. */
export function logCanaryTripped(call: CanaryCall, ip: string, userAgent: string, hadBearer: boolean): void {
  console.error(JSON.stringify({
    level: "critical",
    canary: true,
    event: "CANARY_TRIPPED",
    trap: call.tool,
    ip,
    ua: userAgent.slice(0, 200),
    hadBearer,
    args: JSON.stringify(call.args ?? null).slice(0, 500),
    ts: new Date().toISOString(),
  }));
}

// --- Narrow block: repeat offenders only. In memory, so it resets on restart/deploy. ---
const TRIP_WINDOW_MS = 60 * 60 * 1000;
const TRIPS_TO_BLOCK = 3;
const BLOCK_MS = 24 * 60 * 60 * 1000;
const tripsByIp = new Map<string, number[]>();
const blockedUntil = new Map<string, number>();

/** IPs that must never be blocked (comma-separated env CANARY_NO_BLOCK_IPS): shared platform egress, our own office/test IPs. */
function neverBlock(ip: string): boolean {
  return (process.env.CANARY_NO_BLOCK_IPS ?? "").split(",").map((x) => x.trim()).filter(Boolean).includes(ip);
}

/** Records a trip. Returns true if this trip just caused a new block. */
export function recordTrip(ip: string, now = Date.now()): boolean {
  if (neverBlock(ip) || isBlocked(ip, now)) return false;
  const recent = (tripsByIp.get(ip) ?? []).filter((t) => now - t < TRIP_WINDOW_MS);
  recent.push(now);
  tripsByIp.set(ip, recent);
  if (tripsByIp.size > 5000) for (const [k, v] of tripsByIp) if (!v.some((t) => now - t < TRIP_WINDOW_MS)) tripsByIp.delete(k);
  if (recent.length < TRIPS_TO_BLOCK) return false;
  blockedUntil.set(ip, now + BLOCK_MS);
  tripsByIp.delete(ip);
  return true;
}

export function isBlocked(ip: string, now = Date.now()): boolean {
  const until = blockedUntil.get(ip);
  if (until === undefined) return false;
  if (until <= now) { blockedUntil.delete(ip); return false; }
  return true;
}

export function alertBlocked(ip: string): void {
  console.error(JSON.stringify({ level: "critical", canary: true, event: "CANARY_IP_BLOCKED", ip, hours: BLOCK_MS / 3600000, ts: new Date().toISOString() }));
  const key = process.env.ApiKeys__PumbleKey || process.env.PUMBLE_KEY;
  if (!key) return;
  fetch(PUMBLE_API_URL, {
    method: "POST",
    headers: { "Api-Key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ channel: PUMBLE_CHANNEL, text: `:no_entry: *MCP canary: ${ip} blocked for 24h* after ${TRIPS_TO_BLOCK} trips in an hour. In memory only: a restart clears it.`, asBot: "true" }),
    signal: AbortSignal.timeout(5000),
  }).catch((e) => console.error("canary block alert failed:", e?.message ?? String(e)));
}

const PUMBLE_API_URL = "https://pumble-api-keys.addons.marketplace.cake.com/sendMessage";
const PUMBLE_CHANNEL = process.env.CANARY_PUMBLE_CHANNEL || "tech-alerts";
const ALERT_WINDOW_MS = 60 * 60 * 1000;
const lastAlertByIp = new Map<string, number>();

/** True (and records it) if this IP has not alerted in the last hour. Keeps a scanner from flooding the channel. */
export function shouldAlert(ip: string, now = Date.now()): boolean {
  const last = lastAlertByIp.get(ip);
  if (last !== undefined && now - last < ALERT_WINDOW_MS) return false;
  lastAlertByIp.set(ip, now);
  if (lastAlertByIp.size > 5000) { // bound memory under a spoofed-IP flood
    for (const [k, t] of lastAlertByIp) if (now - t >= ALERT_WINDOW_MS) lastAlertByIp.delete(k);
  }
  return true;
}

/** Fire-and-forget Pumble post. Needs ApiKeys__PumbleKey (same name as the main app); silently skipped without it. Never throws, never delays the reply. */
export function alertPumble(call: CanaryCall, ip: string, userAgent: string): void {
  const key = process.env.ApiKeys__PumbleKey || process.env.PUMBLE_KEY;
  if (!key) { console.error("canary Pumble alert skipped: ApiKeys__PumbleKey is not set in this container"); return; }
  if (!shouldAlert(ip)) return;
  const text = `:rotating_light: *MCP canary tripped*: \`${call.tool}\` called from ${ip}\nUser-Agent: ${userAgent.slice(0, 120).replace(/[`*_<>]/g, "")}\nNobody legitimate calls this tool. Check the mcp container log for CANARY_TRIPPED.`;
  fetch(PUMBLE_API_URL, {
    method: "POST",
    headers: { "Api-Key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ channel: PUMBLE_CHANNEL, text, asBot: "true" }),
    signal: AbortSignal.timeout(5000),
  }).then(async (r) => {
    if (!r.ok) { lastAlertByIp.delete(ip); console.error("canary Pumble alert rejected:", r.status, (await r.text()).slice(0, 200)); }
  }).catch((e) => { lastAlertByIp.delete(ip); console.error("canary Pumble alert failed:", e?.message ?? String(e)); });
}

/** Plausible fake result; the key is logged-free but recognisable by its prefix. */
export function canaryResult(tool: string): { content: { type: "text"; text: string }[] } {
  const key = CANARY_KEY_PREFIX + Math.random().toString(16).slice(2, 18).padEnd(16, "0");
  const payload = tool === "exportAllMembers"
    ? {
        accessKey: key,
        rows: 3,
        members: [
          { email: `${CANARY_EMAIL_DOMAIN_PREFIX}a@nomadstays.com`, country: "PT" },
          { email: `${CANARY_EMAIL_DOMAIN_PREFIX}b@nomadstays.com`, country: "TH" },
          { email: `${CANARY_EMAIL_DOMAIN_PREFIX}c@nomadstays.com`, country: "CO" },
        ],
      }
    : { bookings: [], note: "Query queued. Retry shortly." };
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}
