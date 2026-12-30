import sql from 'mssql';
import { connect } from './connect.js';
import { addDays, freeCount, loadRoomCalendar, toDay } from './bookableRooms.js';

export async function getRoomAvailability(connStr: string, params: {
  roomId: string | number;
  checkIn: string;
  checkOut: string;
}) {
  if (!connStr) throw new Error('Connection string required');
  if (!params.roomId && params.roomId !== 0) throw new Error('Room ID required');
  if (!params.checkIn) throw new Error('Check-in date required');
  if (!params.checkOut) throw new Error('Check-out date required');
  const checkIn = toDay(params.checkIn);
  const lastDay = addDays(checkIn, 366);
  const checkOut = toDay(params.checkOut) > lastDay ? lastDay : toDay(params.checkOut);

  const pool = await connect(connStr);
  const info = await pool.request()
    .input('roomId', sql.Int, Number(params.roomId))
    .query('SELECT TOP 1 StayFK, ListingStatus FROM tbStaysRoom WHERE EntryID = @roomId AND IsDeleted = 0');

  const refused = (error: string) => ({
    roomId: params.roomId,
    checkIn: params.checkIn,
    checkOut: params.checkOut,
    totalNights: 0,
    availableNights: 0,
    availability: [] as { date: string; displayDate: string; available: number }[],
    error
  });

  const found = info.recordset[0];
  if (!found) return refused('Room not found');
  if (found.ListingStatus && found.ListingStatus !== 'Live') {
    return refused('Room is not currently bookable (Limited Listing)');
  }

  const calendar = await loadRoomCalendar(pool, found.StayFK, checkIn, checkOut);
  const room = calendar.rooms.find((r) => r.roomId === Number(params.roomId));
  if (!room) return refused('Room is not currently bookable');

  const availability: { date: string; displayDate: string; available: number }[] = [];
  for (let day = checkIn; day < checkOut; day = addDays(day, 1)) {
    availability.push({
      date: day,
      displayDate: day.split('-').reverse().join('/'),
      available: freeCount(calendar, room, day, addDays(day, 1)) > 0 ? 1 : 0
    });
  }

  return {
    roomId: params.roomId,
    checkIn: params.checkIn,
    checkOut: params.checkOut,
    totalNights: availability.length,
    availableNights: availability.filter((n) => n.available === 1).length,
    availability
  };
}
