import { connect } from './connect.js';
import { addDays, freeRoomIds, loadRoomCalendar, toDay } from './bookableRooms.js';

export async function getAvailabilityByMonth(connStr: string, params: {
  stayId: string | number;
  year: number;
  month: number;
  minLengthOfStay: number;
}) {
  if (!connStr) throw new Error('Connection string required');
  if (!params.stayId && params.stayId !== 0) throw new Error('Stay ID required');
  if (!params.year) throw new Error('Year required');
  if (!params.month) throw new Error('Month required');
  if (!params.minLengthOfStay) throw new Error('Minimum length of stay required');

  const monthStart = toDay(new Date(Date.UTC(params.year, params.month - 1, 1)));
  const nextMonth = toDay(new Date(Date.UTC(params.year, params.month, 1)));
  const length = Math.min(366, Math.max(1, params.minLengthOfStay));

  const calendar = await loadRoomCalendar(
    await connect(connStr), Number(params.stayId), monthStart, addDays(nextMonth, length));

  const dailyAvailability: any[] = [];
  for (let day = monthStart; day < nextMonth; day = addDays(day, 1)) {
    dailyAvailability.push({
      Date: day,
      AvailableRooms: freeRoomIds(calendar, day, addDays(day, length)).length,
      TotalRooms: calendar.totalRooms
    });
  }

  const monthName = new Date(params.year, params.month - 1).toLocaleString('en-US', { month: 'long' });

  return {
    stayId: params.stayId,
    period: `${monthName} ${params.year}`,
    minLengthOfStay: params.minLengthOfStay,
    dailyAvailability
  };
}
