import sql from 'mssql';
import { connect } from './connect.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';

export async function getRoomAmenities(connStr: string, roomId: string | number) {
  if (!connStr) throw new Error('Connection string required');
  if (!roomId && roomId !== 0) throw new Error('Room ID required');
  
  const pool = await connect(connStr);

  try {
    const req = pool.request();
    req.input('roomId', sql.Int, Number(roomId));

    // Get room details including facility IDs and parent stay info for WiFi metrics
    const roomQuery = `
      SELECT 
        SR.EntryID AS RoomID,
        COALESCE(SR.RoomTitle, RT.RoomTypeName) AS RoomName,
        RT.RoomTypeName,
        SR.RoomFacilityFk,
        SR.Beds,
        SR.Persons,
        SR.StayFK,
        S.WiFi_Download_Speed AS WiFiDownloadSpeed,
        S.WiFi_Upload_Speed AS WiFiUploadSpeed,
        S.WiFiJitter,
        ISL.Ping,
        CONVERT(varchar, S.WiFiLastUpdatedTime, 0) AS WiFiLastUpdatedTime
      FROM tbStaysRoom SR
      LEFT JOIN tbRoomTypes RT ON RT.EntryID = SR.RoomTypeFK
      LEFT JOIN tbStays S ON S.EntryId = SR.StayFK
      LEFT JOIN tbInternetSpeedLog ISL ON ISL.StayID = S.EntryId
      WHERE SR.EntryID = @roomId
      AND SR.IsDeleted = 0
    `;

    const roomResult = await req.query(roomQuery);
    
    if (!roomResult.recordset || roomResult.recordset.length === 0) {
      return {
        text: `Room ${roomId} not found or has been deleted`,
        content: []
      };
    }

    const room = roomResult.recordset[0];
    const facilities: string[] = [];

    // Parse facility IDs and fetch facility names
    if (room.RoomFacilityFk && String(room.RoomFacilityFk).trim()) {
      const facilityIds = String(room.RoomFacilityFk)
        .split(',')
        .map(id => id.trim())
        .filter(id => id && !isNaN(Number(id)))
        .map(id => Number(id));

      if (facilityIds.length > 0) {
        const facilityReq = pool.request();
        const placeholders = facilityIds.map((_, i) => `@fid${i}`).join(',');
        
        facilityIds.forEach((id, i) => {
          facilityReq.input(`fid${i}`, sql.Int, id);
        });

        const facilityQuery = `
          SELECT FacilityDetailName, Priority
          FROM tbFacilityDetails
          WHERE EntryID IN (${placeholders})
          AND (IsDeleted = 0 OR IsDeleted = 'false')
          ORDER BY Priority ASC, FacilityDetailName ASC
        `;

        const facilityResult = await facilityReq.query(facilityQuery);
        
        if (facilityResult.recordset) {
          facilities.push(...facilityResult.recordset.map((f: any) => f.FacilityDetailName));
        }
      }
    }

    // Build the response
    const amenities = {
      roomId: room.RoomID,
      roomName: room.RoomName || room.RoomTypeName || `Room ${room.RoomID}`,
      roomType: room.RoomTypeName,
      beds: room.Beds,
      persons: room.Persons,
      facilities: facilities,
      wifi: {
        downloadSpeed: room.WiFiDownloadSpeed ? `${room.WiFiDownloadSpeed} Mbps` : 'Not available',
        uploadSpeed: room.WiFiUploadSpeed ? `${room.WiFiUploadSpeed} Mbps` : 'Not available',
        jitter: room.WiFiJitter ? `${room.WiFiJitter} ms` : 'Not available',
        ping: room.Ping ? `${room.Ping} ms` : 'Not available',
        lastUpdated: room.WiFiLastUpdatedTime || 'Not available'
      }
    };

    // Create a formatted text response
    const textParts = [
      `Room: ${amenities.roomName}`,
      `Room Type: ${amenities.roomType || 'N/A'}`,
      `Beds: ${amenities.beds || 'N/A'}`,
      `Max Persons: ${amenities.persons || 'N/A'}`,
      '',
      'WiFi Information:',
      `  Download Speed: ${amenities.wifi.downloadSpeed}`,
      `  Upload Speed: ${amenities.wifi.uploadSpeed}`,
      `  Jitter: ${amenities.wifi.jitter}`,
      `  Ping: ${amenities.wifi.ping}`,
      `  Last Updated: ${amenities.wifi.lastUpdated}`,
      '',
      `Facilities (${facilities.length}):`,
      ...facilities.map(f => `  • ${f}`)
    ];

    if (facilities.length === 0) {
      textParts.push('  No facilities listed for this room');
    }

    return {
      text: textParts.join('\n'),
      content: [
        {
          type: 'text',
          text: JSON.stringify(amenities, null, 2)
        }
      ]
    };

  } finally {
    // The shared pool is not closed per request (see ./pool.ts).
  }
}
