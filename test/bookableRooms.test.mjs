import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, freeCount, freeRoomIds, loadRoomCalendar } from '../build/db/bookableRooms.js';

const room = { roomId: 1, roomTypeId: 10, allocation: 2, sellUntil: '2027-12-31' };
const calendar = (extra = {}) => ({ totalRooms: 1, rooms: [room], held: [], blocked: [], ...extra });
const held = (checkIn, nights, rooms = 1, roomTypeId = 10) => ({ roomTypeId, checkIn, nights, rooms });
const free = (cal, from = '2027-03-08', to = '2027-03-15') => freeCount(cal, room, from, to);

test('addDays crosses month and year ends', () => {
  assert.equal(addDays('2027-02-28', 1), '2027-03-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
});

test('bookings use up the allocation', () => {
  assert.equal(free(calendar()), 2);
  assert.equal(free(calendar({ held: [held('2027-03-10', 7)] })), 1);
  assert.equal(free(calendar({ held: [held('2027-03-10', 7, 2)] })), 0);
});

test('other room types and back-to-back bookings do not count', () => {
  const cal = calendar({ held: [held('2027-03-01', 7), held('2027-03-15', 7), held('2027-03-08', 7, 2, 99)] });
  assert.equal(free(cal), 2);
});

test('back-to-back bookings take one room between them, not two', () => {
  assert.equal(free(calendar({ held: [held('2027-03-08', 3), held('2027-03-11', 4)] })), 1);
});

test('blocked dates close the room, up to but not including the end date', () => {
  const cal = calendar({ blocked: [{ roomId: 1, start: '2027-03-14', end: '2027-03-20' }] });
  assert.equal(free(cal), 0);
  assert.equal(free(cal, '2027-03-07', '2027-03-14'), 2);
  assert.equal(free(cal, '2027-03-20', '2027-03-27'), 2);
});

test('each kind of block gives its first free date', async () => {
  let sqlText = '';
  const results = [[{ Total: 1 }], [room], [], []];
  const request = { input: () => request, query: async (q) => { sqlText += q; return { recordset: results.shift() }; } };
  await loadRoomCalendar({ request: () => request }, 5, '2027-03-08', '2027-03-15');
  assert.match(sqlText, /inv\.iSyncCal = 1/);
  assert.match(sqlText, /DATEADD\(DAY, 1, CAST\(ISNULL\(inv\.EndDate, inv\.StartDate\) AS DATE\)\)/);
});

test('check-out cannot pass the package end date', () => {
  assert.equal(free(calendar(), '2027-12-24', '2027-12-31'), 2);
  assert.equal(free(calendar(), '2027-12-25', '2028-01-01'), 0);
});

test('a room with no allocation is never free', () => {
  assert.deepEqual(freeRoomIds(calendar({ rooms: [{ ...room, allocation: 0 }] }), '2027-03-08', '2027-03-15'), []);
});

test('a booking with several rows is counted once', async () => {
  const row = { pnr: 'ABC', ...held('2027-03-10', 7) };
  const results = [[{ Total: 1 }], [room], [row, { ...row }], []];
  const request = { input: () => request, query: async () => ({ recordset: results.shift() }) };
  const loaded = await loadRoomCalendar({ request: () => request }, 5, '2027-03-08', '2027-03-15');
  assert.equal(loaded.held.length, 1);
});
