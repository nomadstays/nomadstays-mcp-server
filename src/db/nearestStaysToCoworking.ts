import sql from 'mssql';
import { getPool } from './pool.js';
import { OPEN_ACCOUNT_STAY_FILTER, BOOKABLE_COLUMN, applyBookingStatus } from './stayVisibility.js';
import { searchCoworkingSpaces, getCoworkingSpace, clampLimit, boundingBox, COWORKING_SITE, COWORKING_OSM_ATTRIBUTION } from './coworkingSearch.js';
import type { CoworkingSearchParams, CoworkingSpace } from './coworkingSearch.js';

/**
 * Nearest Stays to each coworking space. Spaces are chosen with the same filters as
 * searchCoworkingSpaces (or one space by id/slug); for every space with usable coordinates the
 * closest Stays are found by great-circle distance, using the same Stay visibility rule as every
 * other search tool (stayVisibility.ts): open-account Stays, bookable ones marked as such.
 *
 * Distance is straight-line, not walking or driving time. Stays are shown under their real name.
 */

export const NEAREST_STAYS_DEFAULT_PER_SPACE = 2;
export const NEAREST_STAYS_MAX_PER_SPACE = 5;
export const NEAREST_STAYS_DEFAULT_MAX_KM = 50;
export const NEAREST_STAYS_MAX_KM = 500;
export const NEAREST_STAYS_MAX_SPACES = 25;

export interface NearestStaysParams {
  coworkingId?: number;
  slug?: string;
  name?: string;
  country?: string;
  city?: string;
  region?: string;
  staysPerSpace?: number;
  maxDistanceKm?: number;
  bookableOnly?: boolean;
  limit?: number;
}

export interface NearbyStay {
  stayId: number;
  title: string;
  city: string | null;
  country: string | null;
  url: string | null;
  latitude: number;
  longitude: number;
  distanceKm: number;
  bookable: boolean;
  bookingStatus: string;
  bookingNote?: string;
}

export interface CoworkingWithNearestStays {
  coworking: Pick<CoworkingSpace, 'coworkingId' | 'name' | 'city' | 'country' | 'latitude' | 'longitude' | 'dataSource' | 'nomadStaysUrl'>;
  nearestStays: NearbyStay[];
}

export interface NearestStaysResult {
  spacesReturned: number;
  results: CoworkingWithNearestStays[];
  notes: string[];
}

function stayUrl(raw: unknown): string | null {
  const u = raw === null || raw === undefined ? '' : String(raw).trim();
  if (!u) return null;
  return /^https?:\/\//i.test(u) ? u : `${COWORKING_SITE}/stay/${u}`;
}

export async function getNearestStaysToCoworking(connStr: string, p: NearestStaysParams): Promise<NearestStaysResult> {
  if (!connStr) throw new Error('Connection string required');
  const perSpace = clampLimit(p.staysPerSpace, NEAREST_STAYS_DEFAULT_PER_SPACE, NEAREST_STAYS_MAX_PER_SPACE);
  const maxKm = Math.min(Math.max(Number(p.maxDistanceKm) || NEAREST_STAYS_DEFAULT_MAX_KM, 1), NEAREST_STAYS_MAX_KM);
  const notes: string[] = [];

  // 1. Choose the coworking spaces.
  let spaces: CoworkingSpace[];
  if (p.coworkingId || p.slug?.trim()) {
    const one = await getCoworkingSpace(connStr, { coworkingId: p.coworkingId, slug: p.slug });
    spaces = one.space ? [one.space] : [];
    if (!one.space) notes.push('No listed coworking space matches that coworkingId or slug.');
  } else {
    const hasFilter = [p.name, p.country, p.city, p.region].some((v) => v?.trim());
    if (!hasFilter) {
      throw new Error("Give 'coworkingId', 'slug', or at least one of 'name', 'country', 'city' or 'region' to choose coworking spaces");
    }
    const search: CoworkingSearchParams = {
      name: p.name,
      country: p.country,
      city: p.city,
      region: p.region,
      limit: clampLimit(p.limit, 10, NEAREST_STAYS_MAX_SPACES),
    };
    const found = await searchCoworkingSpaces(connStr, search);
    spaces = found.spaces;
    if (found.totalMatches > spaces.length) {
      notes.push(`Showing the first ${spaces.length} of ${found.totalMatches} matching coworking spaces. Narrow the filters or raise limit (max ${NEAREST_STAYS_MAX_SPACES}).`);
    }
    if (found.totalMatches === 0) notes.push(...found.notes.filter((n) => n.startsWith('No match')));
  }

  const located = spaces.filter((s) => s.latitude !== null && s.longitude !== null && !(s.latitude === 0 && s.longitude === 0));
  if (located.length < spaces.length) {
    notes.push(`${spaces.length - located.length} coworking space(s) have no usable coordinates and were left out.`);
  }
  if (located.length === 0) return { spacesReturned: 0, results: [], notes };

  // 2. One query: for each space, its nearest Stays (bounding box first, then exact distance).
  const pool = await getPool(connStr);
  const req = pool.request();
  const rowsSql: string[] = [];
  located.forEach((s, i) => {
    const box = boundingBox(s.latitude as number, s.longitude as number, maxKm);
    req.input(`id${i}`, sql.Int, s.coworkingId);
    req.input(`lat${i}`, sql.Float, s.latitude);
    req.input(`lon${i}`, sql.Float, s.longitude);
    req.input(`minLat${i}`, sql.Float, box.minLat);
    req.input(`maxLat${i}`, sql.Float, box.maxLat);
    req.input(`minLon${i}`, sql.Float, box.minLon);
    req.input(`maxLon${i}`, sql.Float, box.maxLon);
    rowsSql.push(`(@id${i}, @lat${i}, @lon${i}, @minLat${i}, @maxLat${i}, @minLon${i}, @maxLon${i})`);
  });
  req.input('perSpace', sql.Int, perSpace);
  req.input('maxKm', sql.Float, maxKm);

  const bookableFilter = p.bookableOnly ? "AND S.Listed = 1 AND ISNULL(S.ListingStatus, '') <> 'LimitedListing'" : '';
  const query = `
    WITH spaces AS (
      SELECT * FROM (VALUES ${rowsSql.join(',\n        ')}) v(CoworkingID, Lat, Lon, MinLat, MaxLat, MinLon, MaxLon)
    ),
    stays AS (
      SELECT S.EntryId, S.Title, S.City, S.URL, CO.CountryName, ${BOOKABLE_COLUMN},
        TRY_CONVERT(float, S.GeoLat) AS Lat, TRY_CONVERT(float, S.GeoLng) AS Lon
      FROM tbStays S
      LEFT JOIN tbCountry CO ON S.Country = CO.CountryId
      WHERE ${OPEN_ACCOUNT_STAY_FILTER} AND S.Title != 'Sample Surf Camper' ${bookableFilter}
    )
    SELECT sp.CoworkingID, n.*
    FROM spaces sp
    CROSS APPLY (
      SELECT TOP (@perSpace) st.EntryId, st.Title, st.City, st.URL, st.CountryName, st.Bookable, st.Lat, st.Lon,
        CAST(2 * 6371 * ASIN(SQRT(
          POWER(SIN(RADIANS(st.Lat - sp.Lat) / 2), 2) +
          COS(RADIANS(sp.Lat)) * COS(RADIANS(st.Lat)) * POWER(SIN(RADIANS(st.Lon - sp.Lon) / 2), 2)
        )) AS float) AS DistanceKm
      FROM stays st
      WHERE st.Lat BETWEEN sp.MinLat AND sp.MaxLat AND st.Lon BETWEEN sp.MinLon AND sp.MaxLon
        AND NOT (st.Lat = 0 AND st.Lon = 0)
        AND 2 * 6371 * ASIN(SQRT(
          POWER(SIN(RADIANS(st.Lat - sp.Lat) / 2), 2) +
          COS(RADIANS(sp.Lat)) * COS(RADIANS(st.Lat)) * POWER(SIN(RADIANS(st.Lon - sp.Lon) / 2), 2)
        )) <= @maxKm
      ORDER BY DistanceKm, st.EntryId
    ) n
    ORDER BY sp.CoworkingID, n.DistanceKm, n.EntryId`;

  const result = await req.query(query);
  const byCoworking = new Map<number, NearbyStay[]>();
  for (const r of result.recordset as any[]) {
    const row = applyBookingStatus({ ...r });
    const list = byCoworking.get(Number(r.CoworkingID)) ?? [];
    list.push({
      stayId: Number(r.EntryId),
      title: String(r.Title ?? '').trim(),
      city: r.City ? String(r.City).trim() : null,
      country: r.CountryName ? String(r.CountryName).trim() : null,
      url: stayUrl(r.URL),
      latitude: Number(Number(r.Lat).toFixed(6)),
      longitude: Number(Number(r.Lon).toFixed(6)),
      distanceKm: Math.round(Number(r.DistanceKm) * 10) / 10,
      bookable: row.bookable,
      bookingStatus: row.bookingStatus,
      ...(row.bookingNote ? { bookingNote: row.bookingNote } : {}),
    });
    byCoworking.set(Number(r.CoworkingID), list);
  }

  const results: CoworkingWithNearestStays[] = located.map((s) => ({
    coworking: {
      coworkingId: s.coworkingId,
      name: s.name,
      city: s.city,
      country: s.country,
      latitude: s.latitude,
      longitude: s.longitude,
      dataSource: s.dataSource,
      nomadStaysUrl: s.nomadStaysUrl,
    },
    nearestStays: byCoworking.get(s.coworkingId) ?? [],
  }));

  const empty = results.filter((r) => r.nearestStays.length === 0).length;
  if (empty > 0) {
    notes.push(`${empty} coworking space(s) have no Stay within ${maxKm} km; raise maxDistanceKm (max ${NEAREST_STAYS_MAX_KM}) to look further.`);
  }
  notes.push('distanceKm is the straight-line distance, not walking or driving time.');
  if (results.some((r) => r.nearestStays.some((s) => !s.bookable))) {
    notes.push("Stays with bookable false can't be booked online right now; offer createStayEnquiry for those, or set bookableOnly to true.");
  }
  if (results.some((r) => r.coworking.dataSource === 'OpenStreetMap')) {
    notes.push(`Where dataSource is OpenStreetMap, the coworking space's name and location come from OpenStreetMap: ${COWORKING_OSM_ATTRIBUTION}.`);
  }
  return { spacesReturned: results.length, results, notes };
}
