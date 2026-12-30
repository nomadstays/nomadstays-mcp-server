/**
 * The one rule for whether a room can be booked, used by every availability tool. It follows
 * the website's booking check (McpStayBookingApiController) and availability calendar:
 *
 * - The Stay is listed, not deleted, suspended, a Limited Listing or Advertising-model.
 * - The room is not deleted, is Live and has no calendar sync error.
 * - It has an active, listed, unsuspended, non-fixed-date package with a listed price, and the
 *   check-out date is not past that package's end date.
 * - The partner has not blocked any of the nights.
 * - On every night its allocation is more than the rooms held by bookings (confirmed, paid, or a
 *   WANTED payment still in progress), counted across all packages of the room. Same as RoomHold
 *   on the website.
 *
 * Dates are 'YYYY-MM-DD' strings; a stay covers the nights from checkIn up to, not including,
 * checkOut.
 */
import sql from 'mssql';

/**
 * The first free date after a block (tbStayRoomInventory as inv). Imported calendar blocks
 * (iSyncCal = 1) store the iCal DTEND, which is already the first free day. Blocks written by
 * hand, by WANTED or by a channel manager store the last blocked night. No end date means the
 * start date only.
 */
const BLOCK_FREE_FROM = `CASE WHEN inv.iSyncCal = 1 AND CAST(inv.EndDate AS DATE) > CAST(inv.StartDate AS DATE)
        THEN CAST(inv.EndDate AS DATE) ELSE DATEADD(DAY, 1, CAST(ISNULL(inv.EndDate, inv.StartDate) AS DATE)) END`;

/** Same as WantedHold.PendingHoldMinutes on the website. */
const PENDING_HOLD_MINUTES = 20;

export interface BookableRoom {
  roomId: number;
  roomTypeId: number;
  allocation: number;
  /** Latest end date of the room's bookable packages. */
  sellUntil: string;
}

export interface HeldRooms {
  roomTypeId: number;
  checkIn: string;
  nights: number;
  rooms: number;
}

export interface BlockedDates {
  roomId: number;
  start: string;
  /** First date no longer blocked. */
  end: string;
}

export interface RoomCalendar {
  /** Rooms of the Stay that are not deleted, bookable or not. */
  totalRooms: number;
  rooms: BookableRoom[];
  held: HeldRooms[];
  blocked: BlockedDates[];
}

export function toDay(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  return date.toISOString().slice(0, 10);
}

export function addDays(day: string, count: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/** How many of a room are free for the whole stay. */
export function freeCount(calendar: RoomCalendar, room: BookableRoom, checkIn: string, checkOut: string): number {
  if (checkOut > room.sellUntil) return 0;
  const isBlocked = calendar.blocked.some(
    (b) => b.roomId === room.roomId && b.start < checkOut && b.end > checkIn,
  );
  if (isBlocked) return 0;
  const bookings = calendar.held.filter(
    (h) => h.roomTypeId === room.roomTypeId && h.checkIn < checkOut && addDays(h.checkIn, h.nights) > checkIn,
  );
  let peak = 0;
  for (let night = checkIn; bookings.length > 0 && night < checkOut; night = addDays(night, 1)) {
    const taken = bookings
      .filter((h) => h.checkIn <= night && addDays(h.checkIn, h.nights) > night)
      .reduce((sum, h) => sum + h.rooms, 0);
    peak = Math.max(peak, taken);
  }
  return Math.max(0, room.allocation - peak);
}

export function freeRoomIds(calendar: RoomCalendar, checkIn: string, checkOut: string): number[] {
  return calendar.rooms.filter((r) => freeCount(calendar, r, checkIn, checkOut) > 0).map((r) => r.roomId);
}

/** Everything needed to answer availability questions for one Stay between two dates. */
export async function loadRoomCalendar(
  pool: sql.ConnectionPool,
  stayId: number,
  from: string,
  to: string,
): Promise<RoomCalendar> {
  const request = () =>
    pool.request().input('stayId', sql.Int, stayId).input('from', sql.Date, from).input('to', sql.Date, to);

  const [total, rooms, held, blocked] = await Promise.all([
    request().query('SELECT COUNT(*) AS Total FROM tbStaysRoom WHERE StayFK = @stayId AND IsDeleted = 0'),
    request().query(`
      SELECT SR.EntryID AS roomId, SR.RoomTypeFK AS roomTypeId, ISNULL(SR.StdAllocation, 0) AS allocation,
             CONVERT(char(10), MAX(ISNULL(CAST(p.EndDate AS DATE), '9999-12-31')), 23) AS sellUntil
      FROM tbStaysRoom SR
      INNER JOIN tbStays S ON S.EntryId = SR.StayFK
      INNER JOIN tbStayPackages p ON p.RoomTypeFK = SR.RoomTypeFK AND p.StayFK = SR.StayFK
      WHERE SR.StayFK = @stayId
        AND SR.IsDeleted = 0 AND SR.ListingStatus = 'Live' AND SR.iCalLastError IS NULL
        AND ISNULL(S.IsDeleted, 0) = 0 AND S.Listed = 1 AND ISNULL(S.Suspended, 0) = 0
        AND ISNULL(S.ListingStatus, '') <> 'LimitedListing' AND ISNULL(S.BusinessModelFK, 1) <> 2
        AND p.IsActive = 1 AND p.Listed = 1 AND ISNULL(p.Suspended, 0) = 0 AND ISNULL(p.FixedStartDate, 0) = 0
        AND EXISTS (SELECT 1 FROM tbStayPrices sp WHERE sp.StayPackagesFK = p.EntryID AND sp.Listed = 1)
      GROUP BY SR.EntryID, SR.RoomTypeFK, SR.StdAllocation
      ORDER BY SR.EntryID
    `),
    // tbBooking is only written after payment, so tbBookingReservations counts too.
    request().query(`
      SELECT B.BookingPNR AS pnr, p.RoomTypeFK AS roomTypeId, CONVERT(char(10), CAST(B.CheckInDate AS DATE), 23) AS checkIn,
             ISNULL(B.Night, 1) AS nights, ISNULL(B.Rooms, 1) AS rooms
      FROM tbBooking B
      INNER JOIN tbStayPackages p ON p.EntryID = B.PackageFK
      WHERE p.StayFK = @stayId AND B.IsConfirmed = 1 AND ISNULL(B.IsDeleted, 0) = 0 AND ISNULL(B.IsCancelled, 0) = 0
        AND CAST(B.CheckInDate AS DATE) < @to AND CAST(DATEADD(DAY, ISNULL(B.Night, 1), B.CheckInDate) AS DATE) > @from
      UNION ALL
      SELECT R.BookingPNR, p.RoomTypeFK, CONVERT(char(10), CAST(R.CheckInDate AS DATE), 23),
             ISNULL(R.Night, 1), ISNULL(R.Rooms, 1)
      FROM tbBookingReservations R
      INNER JOIN tbStayPackages p ON p.EntryID = R.PackageFK
      WHERE p.StayFK = @stayId AND ISNULL(R.IsDeleted, 0) = 0
        AND (R.IsConfirmed = 1 OR (R.Status = 'paid' AND ISNULL(R.ConfirmationStatus, '') <> 'room_taken') OR (R.WantedBidFK IS NOT NULL AND R.Status = 'unpaid'
             AND R.CreatedOn > DATEADD(MINUTE, -${PENDING_HOLD_MINUTES}, SYSUTCDATETIME())))
        AND CAST(R.CheckInDate AS DATE) < @to AND CAST(DATEADD(DAY, ISNULL(R.Night, 1), R.CheckInDate) AS DATE) > @from
        AND NOT EXISTS (SELECT 1 FROM tbBooking B2 WHERE B2.BookingPNR = R.BookingPNR)
    `),
    request().query(`
      SELECT inv.StayRoomFK AS roomId, CONVERT(char(10), CAST(inv.StartDate AS DATE), 23) AS [start],
             CONVERT(char(10), ${BLOCK_FREE_FROM}, 23) AS [end]
      FROM tbStayRoomInventory inv
      INNER JOIN tbStaysRoom SR ON SR.EntryID = inv.StayRoomFK
      WHERE SR.StayFK = @stayId AND ISNULL(inv.IsDeleted, 0) = 0
        AND (inv.IsBlockedDate = 1 OR inv.NewAllocation = 0)
        AND inv.StartDate < @to AND ${BLOCK_FREE_FROM} > @from
    `),
  ]);

  // A booking can have more than one row; count each once per room type, as the website does.
  const seen = new Set<string>();
  const heldRooms = (held.recordset as (HeldRooms & { pnr: string | null })[]).filter((h) => {
    if (h.pnr === null) return true;
    const key = `${h.pnr}|${h.roomTypeId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return {
    totalRooms: total.recordset[0]?.Total ?? 0,
    rooms: rooms.recordset as BookableRoom[],
    held: heldRooms,
    blocked: blocked.recordset as BlockedDates[],
  };
}
