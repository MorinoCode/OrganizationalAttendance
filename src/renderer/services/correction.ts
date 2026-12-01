export interface AttendanceCorrectionInput {
  punchInAt: number | null
  punchOutAt: number | null
  breakMinutes: number
  initialBreakMinutes: number
  notes: string
}

export interface AttendanceCorrectionPayload {
  [key: string]: unknown
  punchInAt: number | null
  punchOutAt: number | null
  notes: string
  breakMinutes?: number
}

/**
 * The modal shows live/stored break minutes. Sending an unchanged value would
 * look like an explicit break edit and would delete the running break log.
 */
export function buildAttendanceCorrectionPayload(
  input: AttendanceCorrectionInput
): AttendanceCorrectionPayload {
  const payload: AttendanceCorrectionPayload = {
    punchInAt: input.punchInAt,
    punchOutAt: input.punchOutAt,
    notes: input.notes
  }
  if (input.breakMinutes !== input.initialBreakMinutes) {
    payload.breakMinutes = input.breakMinutes
  }
  return payload
}
