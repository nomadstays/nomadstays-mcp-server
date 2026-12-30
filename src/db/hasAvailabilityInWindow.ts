import { connect } from './connect.js';
import { addDays, freeRoomIds, loadRoomCalendar, toDay } from './bookableRooms.js';

/**
 * Whether a stay has any opening of at least minLengthOfStay nights that starts on or after
 * fromDate and ends within windowDays of it.
 */
export async function hasAvailabilityInWindow(connStr: string, params: {
  stayId: string | number;
  fromDate: string;
  windowDays: number;
  minLengthOfStay: number;
}) {
  if (!connStr) throw new Error('Connection string required');
  if (!params.stayId && params.stayId !== 0) throw new Error('Stay ID required');
  if (!params.fromDate) throw new Error('fromDate required');
  if (!params.minLengthOfStay) throw new Error('minLengthOfStay required');

  const fromDate = toDay(params.fromDate);
  const windowDays = Math.min(730, Math.max(1, Number(params.windowDays) || 180));
  const minDays = Math.max(1, Number(params.minLengthOfStay));
  const toDate = addDays(fromDate, windowDays);
  const result = { stayId: params.stayId, fromDate: params.fromDate, windowDays, minLengthOfStay: minDays };

  const calendar = await loadRoomCalendar(await connect(connStr), Number(params.stayId), fromDate, toDate);
  if (calendar.rooms.length === 0) return { ...result, available: false, reason: 'no eligible rooms/packages' };

  for (let checkIn = fromDate; addDays(checkIn, minDays) <= toDate; checkIn = addDays(checkIn, 1)) {
    if (freeRoomIds(calendar, checkIn, addDays(checkIn, minDays)).length > 0) {
      return { ...result, available: true, earliestOpenCheckIn: checkIn };
    }
  }
  return { ...result, available: false, earliestOpenCheckIn: null };
}
