import { connect } from './connect.js';
import { addDays, freeRoomIds, loadRoomCalendar, toDay } from './bookableRooms.js';

export async function findNearestAvailability(connStr: string, params: {
  stayId: string | number;
  preferredCheckIn: string;
  minLengthOfStay: number;
  maxLengthOfStay?: number;
  searchWindowDays?: number;
}) {
  if (!connStr) throw new Error('Connection string required');
  if (!params.stayId && params.stayId !== 0) throw new Error('Stay ID required');
  if (!params.preferredCheckIn) throw new Error('Preferred check-in date required');
  if (!params.minLengthOfStay) throw new Error('Minimum length of stay required');

  const preferred = toDay(params.preferredCheckIn);
  const searchWindowDays = Math.min(730, params.searchWindowDays ?? 90);
  const minDays = Math.min(366, Math.max(1, params.minLengthOfStay));
  const maxOptions = 30;

  const calendar = await loadRoomCalendar(
    await connect(connStr), Number(params.stayId), preferred, addDays(preferred, searchWindowDays + minDays));

  const nearestOptions: any[] = [];
  for (let offset = 0; offset <= searchWindowDays && nearestOptions.length < maxOptions; offset++) {
    const checkIn = addDays(preferred, offset);
    const checkOut = addDays(checkIn, minDays);
    const roomIds = freeRoomIds(calendar, checkIn, checkOut);
    if (roomIds.length === 0) continue;
    nearestOptions.push({
      CheckIn: new Date(checkIn),
      CheckOut: new Date(checkOut),
      LengthOfStay: minDays,
      DaysFromPreferredDate: offset,
      roomIds,
      roomTypeIds: roomIds
    });
  }

  return {
    stayId: params.stayId,
    preferredCheckIn: params.preferredCheckIn,
    minLengthOfStay: minDays,
    searchWindowDays,
    nearestOptions
  };
}
