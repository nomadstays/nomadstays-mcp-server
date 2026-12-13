import sql from 'mssql';
import { getPool } from './pool.js';
import { OPEN_ACCOUNT_STAY_FILTER, BOOKABLE_COLUMN, BOOKABLE_FIRST_ORDER, applyBookingStatus } from './stayVisibility.js';
import type { Stay } from '../types/stay.js';

/**
 * Stays whose Work-Readiness Score (WorkReadinessScore, RoomFK = 0 summary row) is at or above a
 * minimum. Only Stays with a number are returned (Status = 'Scored'); Stays with not enough
 * evidence are never returned as low scorers. Bookable Stays come first, then highest score.
 */
export async function getStaysByWorkReadiness(connStr: string, params: {
  minScore: number;
  confidences: string[];
  country?: string;
  city?: string;
  limit?: number;
}): Promise<Stay[]> {
  if (!connStr) throw new Error('Connection string required');
  const limit = Math.min(Math.max(params.limit ?? 15, 1), 50);

  const pool = await getPool(connStr);
  const req = pool.request();
  req.input('minScore', sql.Decimal(3, 1), params.minScore);
  req.input('limit', sql.Int, limit);
  const confNames = params.confidences.map((c, i) => { req.input(`c${i}`, sql.NVarChar(10), c); return `@c${i}`; });

  let extra = '';
  if (params.country && params.country.trim()) {
    req.input('country', sql.NVarChar(100), params.country.trim());
    extra += ' AND (CO.CountryName = @country OR CO.CountryCode2Alpha = @country)';
  }
  if (params.city && params.city.trim()) {
    req.input('city', sql.NVarChar(100), params.city.trim());
    extra += ' AND S.City = @city';
  }

  const query = `
    SELECT TOP (@limit)
      S.EntryId,
      S.Title, S.AltTitle, S.ListingStatus, ${BOOKABLE_COLUMN},
      S.City,
      S.State,
      S.PostCode,
      S.CountryCode2Alpha,
      S.GeoLat,
      S.GeoLng,
      S.Address,
      S.URL,
      S.MainImageName,
      S.ImageName,
      S.Description,
      S.TotalRooms AS NumberOfRooms,
      S.Country AS Country,
      CO.CountryName,
      CO.CountryCode2Alpha,
      S.WiFi_Download_Speed AS WiFiDownloadSpeed,
      S.WiFi_Upload_Speed AS WiFiUploadSpeed
    FROM tbStays S
    JOIN WorkReadinessScore W ON W.StayFK = S.EntryId AND W.RoomFK = 0
    LEFT JOIN tbCountry CO ON S.Country = CO.CountryId
    WHERE ${OPEN_ACCOUNT_STAY_FILTER}
      AND (S.Suspended IS NULL OR S.Suspended = 0)
      AND W.Status = 'Scored'
      AND W.Score >= @minScore
      AND W.Confidence IN (${confNames.join(',')})
      ${extra}
    ORDER BY ${BOOKABLE_FIRST_ORDER}, W.Score DESC, S.Title
  `;
  const result = await req.query(query);
  for (const rec of result.recordset as any[]) {
    if (rec) applyBookingStatus(rec);
  }
  return result.recordset as Stay[];
}
