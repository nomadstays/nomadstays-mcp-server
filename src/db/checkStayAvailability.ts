import { connect } from './connect.js';
import { freeRoomIds, loadRoomCalendar, toDay } from './bookableRooms.js';

export async function checkStayAvailability(connStr: string, params: {
  stayId: string | number;
  checkIn: string;
  checkOut: string;
  roomType?: string;
}) {
  if (!connStr) throw new Error('Connection string required');
  if (!params.stayId && params.stayId !== 0) throw new Error('Stay ID required');
  if (!params.checkIn) throw new Error('Check-in date required');
  if (!params.checkOut) throw new Error('Check-out date required');
  const checkIn = toDay(params.checkIn);
  const checkOut = toDay(params.checkOut);
  if (checkOut <= checkIn) throw new Error('Check-out date must be after check-in date');

  const calendar = await loadRoomCalendar(await connect(connStr), Number(params.stayId), checkIn, checkOut);
  const roomIds = freeRoomIds(calendar, checkIn, checkOut);

  return {
    stayId: params.stayId,
    checkIn: params.checkIn,
    checkOut: params.checkOut,
    available: roomIds.length > 0,
    availableRooms: roomIds.length,
    totalRooms: calendar.totalRooms,
    roomIds,
    /** Same list under its old name, which has always held room ids. */
    roomTypeIds: roomIds,
    details: { availableRoomTypeIds: roomIds, totalRoomTypes: calendar.totalRooms }
  };
}
