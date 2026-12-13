import sql from 'mssql';
import { getPool } from './db/pool.js';

/**
 * Work-Readiness Score: read-only access to the WorkReadinessScore table, which the Nomad Stays
 * site computes nightly (partner-declared details, AI-read photos and saved speed tests).
 * This file only reads it and shapes it for agents. It fails soft: when the table is missing or
 * the query fails, results are returned without a WorkReadiness block.
 */

export const WORK_READINESS_URL = 'https://www.nomadstays.com/work-readiness-score';
export const WORK_READINESS_METHOD =
  'Based on partner-declared details, AI-read photos and saved tests. Each part shows its source. ' +
  'Not yet known is never counted as zero.';

const SOURCE_LABEL: Record<string, string> = {
  speedtest: 'saved speed test',
  photo: 'AI-read photos',
  declared: 'partner-declared',
  computed: 'calculated from listed coworking spaces',
  'photo + declared': 'AI-read photos and partner-declared details',
};

/** Tools whose results hold Stays: each Stay gets a WorkReadiness block. */
export const WORK_READINESS_TOOLS = new Set<string>([
  'getStayByID',
  'getStaysByBudget',
  'getStaysByCountry',
  'getStaysByContinent',
  'getStaysByLocation',
  'getStaysByLifestyle',
  'getStaysByAmenities',
  'getStaysByWiFiSpeed',
  'getStaysByWorkReadiness',
]);

export function dbConnectionFromEnv(): string {
  const raw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
  let c = String(raw).trim().replace(/^=+\s*/, '');
  c = c.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
  return c;
}

type Part = { part: string; earned: number; max: number; source: string; items?: unknown[] };

export interface WorkReadiness {
  status: 'Scored' | 'NotEnoughData' | 'NotYetAssessed';
  score?: number;
  outOf?: number;
  confidence?: string;
  bestRoom?: string;
  parts?: Part[];
  notYetKnown?: string[];
  updated?: string;
  method: string;
  explainedAt: string;
}

function round1(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Shapes one WorkReadinessScore summary row (RoomFK = 0). `full` adds the per-item breakdown. */
export function shapeWorkReadiness(row: any | undefined, full: boolean): WorkReadiness {
  if (!row) {
    return { status: 'NotYetAssessed', method: WORK_READINESS_METHOD, explainedAt: WORK_READINESS_URL };
  }
  const out: WorkReadiness = {
    status: row.Status === 'Scored' ? 'Scored' : 'NotEnoughData',
    method: WORK_READINESS_METHOD,
    explainedAt: WORK_READINESS_URL,
  };
  let detail: any[] = [];
  try { detail = JSON.parse(row.DetailJson ?? '[]') ?? []; } catch { detail = []; }
  const known = detail.filter((d) => d?.hasEvidence);
  out.parts = known.map((d) => {
    const p: Part = {
      part: String(d.label),
      earned: round1(Number(d.earned)),
      max: Number(d.max),
      source: SOURCE_LABEL[String(d.source)] ?? String(d.source),
    };
    if (full && Array.isArray(d.items)) {
      p.items = d.items.map((i: any) => ({ item: i.label, earned: round1(Number(i.earned)), max: Number(i.max), source: SOURCE_LABEL[String(i.source)] ?? i.source, note: i.note || undefined }));
    }
    return p;
  });
  out.notYetKnown = detail.filter((d) => !d?.hasEvidence).map((d) => String(d.label));
  if (row.ComputedOn) out.updated = new Date(row.ComputedOn).toISOString().slice(0, 10);
  if (out.status === 'Scored') {
    out.score = Number(row.Score);
    out.outOf = 10;
    out.confidence = String(row.Confidence);
    if (row.BestRoomTitle) out.bestRoom = String(row.BestRoomTitle);
  }
  return out;
}

/** Fetches summary rows for the given Stay ids. Returns an empty map on any failure. */
export async function loadWorkReadiness(connStr: string, ids: number[]): Promise<Map<number, any>> {
  const map = new Map<number, any>();
  const clean = [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (!connStr || clean.length === 0) return map;
  try {
    const pool = await getPool(connStr);
    const req = pool.request();
    const names = clean.map((id, i) => { req.input(`id${i}`, sql.Int, id); return `@id${i}`; });
    const result = await req.query(`
      SELECT W.StayFK, W.Status, W.Score, W.Confidence, W.DetailJson, W.ComputedOn,
             CASE WHEN W.BestRoomFK > 0 THEN R.RoomTitle ELSE NULL END AS BestRoomTitle
      FROM WorkReadinessScore W
      LEFT JOIN tbStaysRoom R ON R.EntryID = W.BestRoomFK
      WHERE W.RoomFK = 0 AND W.StayFK IN (${names.join(',')})`);
    for (const r of result.recordset as any[]) map.set(Number(r.StayFK), r);
  } catch (err) {
    console.error('Work-Readiness lookup skipped:', (err as any)?.message ?? err);
  }
  return map;
}

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: any; [k: string]: unknown };

/**
 * Adds a WorkReadiness block to every Stay in a Stay-returning tool result. Handles a bare array,
 * `{ stays: [...] }` and a single Stay object. Any other shape is returned unchanged.
 */
export async function withWorkReadiness<T extends ToolResult>(toolName: string, result: T): Promise<T> {
  if (!WORK_READINESS_TOOLS.has(toolName)) return result;
  if (result.isError || !Array.isArray(result.content) || result.content.length === 0) return result;
  const first = result.content[0];
  if (first.type !== 'text' || !first.text) return result;

  let parsed: any;
  try { parsed = JSON.parse(first.text); } catch { return result; }

  let stays: any[] | null = null;
  let single = false;
  if (Array.isArray(parsed)) stays = parsed;
  else if (parsed && Array.isArray(parsed.stays)) stays = parsed.stays;
  else if (parsed && typeof parsed === 'object' && (parsed.EntryId ?? parsed.entryId) != null) { stays = [parsed]; single = true; }
  if (!stays || stays.length === 0) return result;

  const idOf = (s: any) => Number(s?.EntryId ?? s?.entryId);
  const rows = await loadWorkReadiness(dbConnectionFromEnv(), stays.map(idOf));
  const full = toolName === 'getStayByID';
  for (const s of stays) {
    if (!s || typeof s !== 'object') continue;
    s.WorkReadiness = shapeWorkReadiness(rows.get(idOf(s)), full);
  }

  const text = JSON.stringify(single ? stays[0] : parsed);
  const content = [{ ...first, text }, ...result.content.slice(1)];
  const next: any = { ...result, content };
  if (next.structuredContent && Array.isArray(next.structuredContent.stays)) {
    next.structuredContent = { ...next.structuredContent, stays: next.structuredContent.stays.map((s: any) => {
      const r = rows.get(idOf(s));
      return { ...s, WorkReadiness: shapeWorkReadiness(r, full) };
    }) };
  }
  return next as T;
}

/** Minimum-confidence ranks for the search tool. */
const CONF_RANK: Record<string, number> = { Low: 1, Medium: 2, High: 3 };

export interface WorkReadinessSearch {
  minScore?: number;
  minConfidence?: string;
  country?: string;
  city?: string;
  limit?: number;
}

export function clampScore(n: unknown, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(10, Math.max(0, v));
}

export function allowedConfidences(min: string | undefined): string[] {
  const rank = CONF_RANK[min ?? 'Medium'] ?? CONF_RANK.Medium;
  return Object.keys(CONF_RANK).filter((k) => CONF_RANK[k] >= rank);
}
