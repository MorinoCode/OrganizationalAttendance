import { createRequire } from "node:module"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

import { buildAttendanceCorrectionPayload } from "../src/renderer/services/correction"

const require = createRequire(import.meta.url)
const database = require("../src/main/db/index.cjs") as {
  initDatabaseFromFile: (filePath: string) => unknown
  closeDatabase: () => void
  getDb: () => {
    exec: (sql: string) => void
    prepare: (sql: string) => { get: (...params: unknown[]) => any; all: (...params: unknown[]) => any[]; run: (...params: unknown[]) => any }
  }
}
const repositories = require("../src/main/db/repositories.cjs")

function resetDatabase(): void {
  const db = database.getDb()
  db.exec("DELETE FROM break_logs")
  db.exec("DELETE FROM attendance_records")
  db.exec("DELETE FROM payslips")
  db.exec("DELETE FROM employees")
  db.exec("DELETE FROM audit_logs")
}

function seedOnBreak(now: number) {
  const employee = repositories.saveEmployee(
    { fullName: "Break Employee", employeeCode: "BRK-1", department: "Operations", salaryType: "hourly", baseRateMinor: 5000 },
    "test"
  )
  repositories.punchIn(employee.id, { now: now - 180 * 60_000 })
  repositories.startBreak(employee.id, { now: now - 60 * 60_000 })
  const rows = repositories.listAttendance({ employeeId: employee.id })
  return { employee, record: rows[0] }
}

beforeEach(() => {
  database.initDatabaseFromFile(":memory:")
  resetDatabase()
  repositories.updateSettings(
    { companyName: "Test Co", currency: "KWD", currencyDecimals: 3, workDays: [0, 1, 2, 3, 4, 5, 6], isConfigured: true },
    "test"
  )
})

afterAll(() => {
  database.closeDatabase()
})

describe("attendance correction while on break", () => {
  it("does not send unchanged break minutes, keeping the open break and its logs", () => {
    const now = Date.now()
    const { employee, record } = seedOnBreak(now)
    expect(record.status).toBe("on_break")
    expect(record.breakMinutes).toBe(0)

    const unchanged = buildAttendanceCorrectionPayload({
      punchInAt: record.punchInAt,
      punchOutAt: null,
      breakMinutes: record.breakMinutes,
      initialBreakMinutes: record.breakMinutes,
      notes: ""
    })
    expect(unchanged).not.toHaveProperty("breakMinutes")

    const saved = repositories.correctAttendance(record.id, unchanged, "test")
    expect(saved.status).toBe("on_break")
    expect(saved.breakMinutes).toBe(0)
    expect(saved.breaks).toHaveLength(1)
    expect(saved.breaks[0].breakEndAt).toBeNull()

    const logs = database.getDb().prepare("SELECT COUNT(*) AS n FROM break_logs WHERE attendance_id = ?").get(record.id)
    expect(Number(logs.n)).toBe(1)

    // The running break is still controllable after the correction form saved.
    const ended = repositories.endBreak(employee.id, { now })
    expect(ended.status).toBe("present")
    expect(ended.breakMinutes).toBe(60)
    expect(ended.breaks[0].breakEndAt).not.toBeNull()

    const completed = repositories.punchOut(employee.id, { now: now + 60_000 })
    expect(completed.status).toBe("completed")
    expect(completed.breakMinutes).toBe(60)
    expect(completed.netMinutes).toBe(121)
  })

  it("closes an open break when a correction sets the punch-out", () => {
    const now = Date.now()
    const { record } = seedOnBreak(now)

    const saved = repositories.correctAttendance(record.id, {
      punchInAt: record.punchInAt,
      punchOutAt: now,
      notes: ""
    }, "test")

    expect(saved.status).toBe("completed")
    expect(saved.breakMinutes).toBe(60)
    expect(saved.netMinutes).toBe(120)
    expect(saved.breaks).toHaveLength(1)
    expect(saved.breaks[0].breakEndAt).not.toBeNull()
  })

  it("only replaces break logs when the break field was actually edited", () => {
    const now = Date.now()
    const { record } = seedOnBreak(now)

    const edited = buildAttendanceCorrectionPayload({
      punchInAt: record.punchInAt,
      punchOutAt: null,
      breakMinutes: 15,
      initialBreakMinutes: record.breakMinutes,
      notes: "manual adjustment"
    })
    expect(edited.breakMinutes).toBe(15)

    const saved = repositories.correctAttendance(record.id, edited, "test")
    expect(saved.status).toBe("present")
    expect(saved.breakMinutes).toBe(15)
    expect(saved.breaks).toHaveLength(0)
  })
})
