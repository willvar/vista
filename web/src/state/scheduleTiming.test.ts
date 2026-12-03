import assert from 'node:assert/strict'
import test from 'node:test'
import { clockWithSeconds, scheduleClock, scheduleDateTime } from './scheduleTiming.ts'

test('schedule form clocks preserve seconds and accept saved minute-only values', () => {
  assert.equal(scheduleClock('09:30'), '09:30')
  assert.equal(clockWithSeconds('09:30'), '09:30:00')
  assert.equal(scheduleClock('9:3:5'), '09:03:05')
  assert.equal(scheduleClock('00:00:00'), '00:00:00')
  for (const invalid of ['24:00:00', '00:60:00', '00:00:60', '09::00', '09:00:', '09:01:0.5']) assert.equal(scheduleClock(invalid), '')
})

test('date-time input normalizes wall time without changing the date or time zone', () => {
  assert.equal(scheduleDateTime('2028-02-29 9:03:05'), '2028-02-29T09:03:05')
  assert.equal(scheduleDateTime('2028-02-29T09:03'), '2028-02-29T09:03')
  for (const invalid of ['2027-02-29 09:30:15', '2027-06-31T09:00', '2027-01-01', '2027-01-01 09:30:15Z']) assert.equal(scheduleDateTime(invalid), '')
})
