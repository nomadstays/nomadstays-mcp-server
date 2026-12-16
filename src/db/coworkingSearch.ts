import sql from 'mssql';
import { getPool } from './pool.js';

/**
 * Coworking discovery: read-only search over the public coworking directory (tbCoworking rows
 * with Listed = 1, the same rows nomadstays.com/coworking-locations shows).
 *
 * What is never returned: the operator's email, phone, owner account or subscription details.
 * Lat/Lon are stored as text in tbCoworking, so they are converted with TRY_CONVERT and rows
 * without usable coordinates are simply left out of location searches.
 */

export const COWORKING_SITE = 'https://www.nomadstays.com';

export const COWORKING_WIFI_TESTED_NOTE =
  "Where wifi.basis is 'saved speed test', the figures come from a speed test saved to the listing (testedOn is its month). " +
  'They are not typed in by the space or taken from a router specification. Do not call them independent or verified by Nomad Stays staff.';

export const COWORKING_WIFI_UNTESTED_NOTE =
  "Where wifi.basis is 'listing figure, no test date', the speed was entered on the listing and has no saved speed test behind it. " +
  'Say it is the figure on the listing, not a measured speed test.';

export const COWORKING_OSM_ATTRIBUTION = '© OpenStreetMap contributors (ODbL), openstreetmap.org/copyright';

export interface CoworkingSearchParams {
  name?: string;
  country?: string;
  city?: string;
  region?: string;
  minWiFiDownloadSpeed?: number;
  minWiFiUploadSpeed?: number;
  hasWiFiTest?: boolean;
  nearLat?: number;
  nearLon?: number;
  radiusKm?: number;
  sortBy?: 'distance' | 'wifi' | 'name';
  limit?: number;
}

export interface CoworkingSpace {
  coworkingId: number;
  name: string;
  address: string | null;
  city: string | null;
  region: string | null;
  postcode: string | null;
  country: string | null;
  countryCode: string | null;
  latitude: number | null;
  longitude: number | null;
  distanceKm?: number;
  website: string | null;
  description?: string | null;
  wifi: {
    downloadMbps: number;
    uploadMbps: number | null;
    jitterMs: number | null;
    testedOn: string | null;
    basis: 'saved speed test' | 'listing figure, no test date';
  } | null;
  dataSource: 'OpenStreetMap' | 'Google Maps' | 'Nomad Stays';
  nomadStaysUrl: string | null;
}

export interface CoworkingSearchResult {
  totalMatches: number;
  returned: number;
  spaces: CoworkingSpace[];
  notes: string[];
}

/** Escapes a value for use inside LIKE so a user's % _ [ are matched literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\[%_]/g, (m) => `[${m}]`);
}

export function clampLimit(value: unknown, fallback = 15, max = 50): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/** A bounding box around a point; the SQL then orders by exact great-circle distance. */
export function boundingBox(lat: number, lon: number, radiusKm: number) {
  const dLat = radiusKm / 111.32;
  const cos = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const dLon = Math.min(radiusKm / (111.32 * cos), 180);
  return { minLat: lat - dLat, maxLat: lat + dLat, minLon: lon - dLon, maxLon: lon + dLon };
}

let optionalColumns: Promise<{ jitter: boolean; tested: boolean }> | null = null;

/** WiFiJitter / WiFiLastUpdatedTime arrive with sql/add-coworking-wifi-columns*.sql; tolerate an environment that has not run it yet. */
function wifiColumns(pool: sql.ConnectionPool) {
  if (!optionalColumns) {
    optionalColumns = pool
      .request()
      .query(
        "SELECT COL_LENGTH('dbo.tbCoworking','WiFiJitter') AS j, COL_LENGTH('dbo.tbCoworking','WiFiLastUpdatedTime') AS t"
      )
      .then((r) => ({ jitter: r.recordset[0]?.j != null, tested: r.recordset[0]?.t != null }))
      .catch((err) => {
        optionalColumns = null;
        throw err;
      });
  }
  return optionalColumns;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function text(v: unknown): string | null {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s.length > 0 ? s : null;
}

function toSpace(r: any, withDescription: boolean): CoworkingSpace {
  const lat = num(r.Latitude);
  const lon = num(r.Longitude);
  const down = num(r.WiFi_Download_Speed);
  const up = num(r.WiFi_Upload_Speed);
  const tested = r.WiFiLastUpdatedTime instanceof Date ? r.WiFiLastUpdatedTime.toISOString().slice(0, 7) : null;
  const source = String(r.DiscoverySource ?? '').toLowerCase();
  const slug = text(r.ShortURL);
  const space: CoworkingSpace = {
    coworkingId: Number(r.CoworkingID),
    name: String(r.CoworkingName ?? '').trim(),
    address: text(r.CoworkingAddress),
    city: text(r.CoworkingCity),
    region: text(r.CoworkingState),
    postcode: text(r.CoworkingPCode),
    country: text(r.CountryName),
    countryCode: text(r.CoworkingCountryCode),
    latitude: lat !== null && lon !== null ? lat : null,
    longitude: lat !== null && lon !== null ? lon : null,
    website: text(r.CoworkingURL),
    wifi: down !== null && down > 1
      ? {
          downloadMbps: down,
          uploadMbps: up,
          jitterMs: num(r.WiFiJitter),
          testedOn: tested,
          basis: tested ? 'saved speed test' : 'listing figure, no test date',
        }
      : null,
    dataSource: source === 'osm' ? 'OpenStreetMap' : source === 'google' ? 'Google Maps' : 'Nomad Stays',
    nomadStaysUrl: slug ? `${COWORKING_SITE}/coworking-space/${encodeURIComponent(slug)}` : null,
  };
  const dist = num(r.DistanceKm);
  if (dist !== null) space.distanceKm = Math.round(dist * 10) / 10;
  if (withDescription) space.description = text(r.MetaDescription);
  return space;
}

function notesFor(spaces: CoworkingSpace[]): string[] {
  const notes: string[] = [];
  if (spaces.some((s) => s.wifi?.basis === 'saved speed test')) notes.push(COWORKING_WIFI_TESTED_NOTE);
  if (spaces.some((s) => s.wifi?.basis === 'listing figure, no test date')) notes.push(COWORKING_WIFI_UNTESTED_NOTE);
  if (spaces.some((s) => s.dataSource === 'OpenStreetMap')) {
    notes.push(`Where dataSource is OpenStreetMap, name, address and location come from OpenStreetMap: ${COWORKING_OSM_ATTRIBUTION}.`);
  }
  if (spaces.some((s) => s.wifi === null)) {
    notes.push('A space with wifi null has no saved speed test yet; that does not mean its Wi-Fi is slow or missing.');
  }
  return notes;
}

const SELECT_COLUMNS = (cols: { jitter: boolean; tested: boolean }) => `
        c.CoworkingID, c.CoworkingName, c.CoworkingAddress, c.CoworkingCity, c.CoworkingState,
        c.CoworkingPCode, c.CoworkingCountryCode, c.CoworkingURL, c.ShortURL, c.DiscoverySource,
        c.MetaDescription, c.WiFi_Download_Speed, c.WiFi_Upload_Speed,
        ${cols.jitter ? 'c.WiFiJitter' : 'CAST(NULL AS int) AS WiFiJitter'},
        ${cols.tested ? 'c.WiFiLastUpdatedTime' : 'CAST(NULL AS datetime) AS WiFiLastUpdatedTime'},
        ctry.CountryName`;

export async function searchCoworkingSpaces(connStr: string, p: CoworkingSearchParams): Promise<CoworkingSearchResult> {
  if (!connStr) throw new Error('Connection string required');
  const limit = clampLimit(p.limit);
  const pool = await getPool(connStr);
  const cols = await wifiColumns(pool);
  const req = pool.request();
  const where: string[] = ['c.Listed = 1'];
  const notes: string[] = [];

  if (p.name?.trim()) {
    req.input('name', sql.NVarChar(200), `%${escapeLike(p.name.trim())}%`);
    where.push('c.CoworkingName LIKE @name');
  }
  if (p.country?.trim()) {
    const country = p.country.trim();
    if (/^[A-Za-z]{2}$/.test(country)) {
      req.input('cc', sql.VarChar(2), country.toUpperCase());
      where.push('c.CoworkingCountryCode = @cc');
    } else {
      req.input('countryName', sql.NVarChar(100), country);
      where.push('ctry.CountryName = @countryName');
    }
  }
  if (p.city?.trim()) {
    req.input('city', sql.NVarChar(100), `%${escapeLike(p.city.trim())}%`);
    where.push('c.CoworkingCity LIKE @city');
  }
  if (p.region?.trim()) {
    req.input('region', sql.NVarChar(100), `%${escapeLike(p.region.trim())}%`);
    where.push('c.CoworkingState LIKE @region');
  }
  if (p.minWiFiDownloadSpeed !== undefined && Number.isFinite(p.minWiFiDownloadSpeed)) {
    req.input('minDown', sql.Float, p.minWiFiDownloadSpeed);
    where.push('c.WiFi_Download_Speed >= @minDown');
  }
  if (p.minWiFiUploadSpeed !== undefined && Number.isFinite(p.minWiFiUploadSpeed)) {
    req.input('minUp', sql.Float, p.minWiFiUploadSpeed);
    where.push('c.WiFi_Upload_Speed >= @minUp');
  }
  if (p.hasWiFiTest) where.push('c.WiFi_Download_Speed > 1');

  const near = p.nearLat !== undefined && p.nearLon !== undefined;
  if ((p.nearLat === undefined) !== (p.nearLon === undefined)) {
    throw new Error("Give both 'nearLat' and 'nearLon' to search by location");
  }
  if (near) {
    const lat = p.nearLat as number;
    const lon = p.nearLon as number;
    if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) {
      throw new Error("'nearLat' must be between -90 and 90 and 'nearLon' between -180 and 180");
    }
    const radius = Math.min(Math.max(Number(p.radiusKm) || 25, 1), 500);
    const box = boundingBox(lat, lon, radius);
    req.input('lat', sql.Float, lat);
    req.input('lon', sql.Float, lon);
    req.input('radius', sql.Float, radius);
    req.input('minLat', sql.Float, box.minLat);
    req.input('maxLat', sql.Float, box.maxLat);
    req.input('minLon', sql.Float, box.minLon);
    req.input('maxLon', sql.Float, box.maxLon);
    notes.push(`Within ${radius} km of ${lat}, ${lon}.`);
  }

  const orderBy =
    p.sortBy === 'wifi' ? 'x.WiFi_Download_Speed DESC, x.CoworkingName'
    : p.sortBy === 'name' ? 'x.CoworkingName'
    : near ? 'x.DistanceKm, x.CoworkingName'
    : p.minWiFiDownloadSpeed !== undefined || p.hasWiFiTest ? 'x.WiFi_Download_Speed DESC, x.CoworkingName'
    : 'x.CoworkingName';
  if (p.sortBy === 'distance' && !near) throw new Error("sortBy 'distance' needs 'nearLat' and 'nearLon'");

  req.input('limit', sql.Int, limit);
  const query = `
    WITH base AS (
      SELECT ${SELECT_COLUMNS(cols)},
        TRY_CONVERT(float, c.Lat) AS Latitude,
        TRY_CONVERT(float, c.Lon) AS Longitude
      FROM dbo.tbCoworking c
      LEFT JOIN dbo.tbCountry ctry ON ctry.CountryCode2Alpha = c.CoworkingCountryCode
      WHERE ${where.join('\n        AND ')}
    ),
    located AS (
      SELECT b.*, ${near
        ? `CAST(2 * 6371 * ASIN(SQRT(
             POWER(SIN(RADIANS(b.Latitude - @lat) / 2), 2) +
             COS(RADIANS(@lat)) * COS(RADIANS(b.Latitude)) * POWER(SIN(RADIANS(b.Longitude - @lon) / 2), 2)
           )) AS float)`
        : 'CAST(NULL AS float)'} AS DistanceKm
      FROM base b
      ${near ? `WHERE b.Latitude BETWEEN @minLat AND @maxLat AND b.Longitude BETWEEN @minLon AND @maxLon
        AND NOT (b.Latitude = 0 AND b.Longitude = 0)` : ''}
    ),
    filtered AS (
      SELECT * FROM located ${near ? 'WHERE DistanceKm <= @radius' : ''}
    )
    SELECT TOP (@limit) x.*, COUNT(*) OVER() AS TotalMatches
    FROM filtered x
    ORDER BY ${orderBy}`;

  const result = await req.query(query);
  const rows = result.recordset as any[];
  const spaces = rows.map((r) => toSpace(r, false));
  const total = rows.length > 0 ? Number(rows[0].TotalMatches) : 0;
  if (total > spaces.length) notes.push(`Showing ${spaces.length} of ${total} matches. Narrow the search or raise limit (max 50).`);
  if (total === 0 && p.country && !/^[A-Za-z]{2}$/.test(p.country.trim())) {
    notes.push("No match. 'country' must be the exact country name (use getCountryOptions) or a 2-letter code such as PT.");
  }
  return { totalMatches: total, returned: spaces.length, spaces, notes: [...notes, ...notesFor(spaces)] };
}

export async function getCoworkingSpace(
  connStr: string,
  p: { coworkingId?: number; slug?: string }
): Promise<{ space: CoworkingSpace | null; notes: string[] }> {
  if (!connStr) throw new Error('Connection string required');
  const slug = p.slug?.trim().replace(/^.*\/coworking-space\//, '').replace(/[?#].*$/, '');
  if (!p.coworkingId && !slug) throw new Error("Give 'coworkingId' or 'slug'");
  const pool = await getPool(connStr);
  const cols = await wifiColumns(pool);
  const req = pool.request();
  let match: string;
  if (p.coworkingId) {
    req.input('id', sql.Int, p.coworkingId);
    match = 'c.CoworkingID = @id';
  } else {
    req.input('slug', sql.NVarChar(300), slug);
    match = 'c.ShortURL = @slug';
  }
  const result = await req.query(`
    SELECT TOP 1 ${SELECT_COLUMNS(cols)},
      TRY_CONVERT(float, c.Lat) AS Latitude,
      TRY_CONVERT(float, c.Lon) AS Longitude
    FROM dbo.tbCoworking c
    LEFT JOIN dbo.tbCountry ctry ON ctry.CountryCode2Alpha = c.CoworkingCountryCode
    WHERE c.Listed = 1 AND ${match}`);
  const row = result.recordset[0];
  if (!row) return { space: null, notes: ['No listed coworking space matches.'] };
  const space = toSpace(row, true);
  return { space, notes: notesFor([space]) };
}
