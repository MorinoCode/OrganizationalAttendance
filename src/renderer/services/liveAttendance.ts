import { AttendanceRecord } from "../types"

type ShiftTimes = Pick<AttendanceRecord, "punchInAt" | "punchOutAt">

/**
 * A record is only an open shift when it has a punch-in and no punch-out.
 * Absent rows (both null) are not shifts and must never get live calculations.
 */
export function isOpenShift(record: ShiftTimes): boolean {
  return record.punchInAt != null && record.punchOutAt == null
}

/** Minutes accrued by the currently running break, if any. */
export function activeBreakMinutes(record: AttendanceRecord, now: number): number {
  if (!isOpenShift(record)) return 0
  const running = record.breaks?.find(item => item.breakEndAt === null)
  if (!running) return 0
  return Math.max(0, Math.floor((now - running.breakStartAt) / 60000))
}

/**
 * `breakMinutes` holds stored (closed) breaks only. Add the running break here
 * exactly once so the kiosk never double-counts it.
 */
export function totalBreakMinutes(records: AttendanceRecord[], now: number): number {
  return records.reduce(
    (total, record) => total + record.breakMinutes + activeBreakMinutes(record, now),
    0
  )
}

/** Net minutes for an open shift, including the running break once. */
export function liveWorkedMinutes(record: AttendanceRecord, now: number): number {
  if (!isOpenShift(record) || record.punchInAt === null) return 0
  const gross = Math.max(0, Math.floor((now - record.punchInAt) / 60000))
  return Math.max(0, gross - record.breakMinutes - activeBreakMinutes(record, now))
}

/** Net minutes for display in reports: open shifts use the live value. */
export function displayedNetMinutes(record: AttendanceRecord, now: number): number {
  return isOpenShift(record) ? liveWorkedMinutes(record, now) : record.netMinutes
}

/** Break minutes for display in reports: open shifts include the running break. */
export function displayedBreakMinutes(record: AttendanceRecord, now: number): number {
  return isOpenShift(record) ? record.breakMinutes + activeBreakMinutes(record, now) : record.breakMinutes
}

/** Total net minutes for today's cards, including running breaks once. */
export function todayNetMinutes(records: AttendanceRecord[], now: number): number {
  return records.reduce((total, record) => total + displayedNetMinutes(record, now), 0)
}
