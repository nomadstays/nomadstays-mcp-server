import sql from 'mssql';
import { connect } from './connect.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';

export async function getAllAmenities(connStr: string) {
  if (!connStr) throw new Error('Connection string required');
  
  const pool = await connect(connStr);

  try {
    const req = pool.request();

    // Query to get all amenities and categorize them based on IsStayFacility and IsRoomFacility flags
    const query = `
      SELECT 
        fd.EntryID,
        fd.FacilityDetailName,
        f.IsStayFacility,
        f.IsRoomFacility
      FROM tbFacilityDetails fd
      LEFT JOIN tbFacilities f ON fd.FacilityFK = f.EntryID
      WHERE (fd.IsDeleted = 0 OR fd.IsDeleted = 'false')
      ORDER BY fd.FacilityDetailName
    `;

    const result = await req.query(query);
    
    // Group amenities by facility type
    const stayAmenities: string[] = [];
    const roomAmenities: string[] = [];

    if (result.recordset && Array.isArray(result.recordset)) {
      for (const row of result.recordset) {
        const name = String(row.FacilityDetailName || '').trim();
        if (!name) continue;
        
        const isStay = row.IsStayFacility;
        const isRoom = row.IsRoomFacility;
        
        // Categorize based on the facility flags
        if (isRoom && (isRoom === 1 || isRoom === '1' || isRoom === true || isRoom === 'true')) {
          if (!roomAmenities.includes(name)) {
            roomAmenities.push(name);
          }
        } else if (isStay && (isStay === 1 || isStay === '1' || isStay === true || isStay === 'true')) {
          if (!stayAmenities.includes(name)) {
            stayAmenities.push(name);
          }
        } else {
          // Default to stay amenities if flags are not set
          if (!stayAmenities.includes(name)) {
            stayAmenities.push(name);
          }
        }
      }
    }

    // Format as text response
    const textParts = [];
    textParts.push(`Stay Amenities (${stayAmenities.length}):`);
    if (stayAmenities.length > 0) {
      textParts.push(...stayAmenities.map(a => `  • ${a}`));
    } else {
      textParts.push('  None listed');
    }
    
    textParts.push('');
    textParts.push(`Room Amenities (${roomAmenities.length}):`);
    if (roomAmenities.length > 0) {
      textParts.push(...roomAmenities.map(a => `  • ${a}`));
    } else {
      textParts.push('  None listed');
    }

    return {
      text: textParts.join('\n'),
      stayAmenities,
      roomAmenities
    };
  } finally {
  }
}
