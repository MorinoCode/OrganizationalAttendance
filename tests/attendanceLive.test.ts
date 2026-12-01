import { createRequire } from "node:module"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

import {
  activeBreakMinutes,
  displayedBreakMinutes,
  displayedNetMinutes,
  isOpenShift,
  liveWorkedMinutes,
  totalBreakMinutes,
  todayNetMinutes
} from "../src/renderer/services/liveAttendance"

const require = createRequire(import.meta.url)
const database = require("../src/main/db/index.cjs") as {
  initDatabaseFromFile: (filePath: string) => unknown
  closeDatabase: () => void
  getDb: () => {
    exec: (sql: string) => void
    prepare: (sql: string) => { get: (...params: unknown[]) => any; all: (...params: unknown[]) => any[] }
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

describe("live attendance math", () => {
  it("keeps stored break minutes free of the running break, then counts it exactly once in the kiosk", () => {
    const employee = repositories.saveEmployee(
      { fullName: "Live Employee", employeeCode: "LIVE-1", department: "Operations", salaryType: "hourly", baseRateMinor: 5000 },
      "test"
    )
    const now = Date.now()
    repositories.punchIn(employee.id, { now: now - 40 * 60_000 })
    repositories.startBreak(employee.id, { now: now - 30 * 60_000 })

    const rows = repositories.listAttendance({ employeeId: employee.id })
    expect(rows).toHaveLength(1)
    const record = rows[0]

    // The repository exposes the stored value only. The kiosk adds the live break.
    expect(record.status).toBe("on_break")
    expect(record.breakMinutes).toBe(0)
    expect(record.breaks).toHaveLength(1)
    expect(record.breaks[0].breakEndAt).toBeNull()

    expect(isOpenShift(record)).toBe(true)
    expect(activeBreakMinutes(record, now)).toBe(30)
    expect(totalBreakMinutes([record], now)).toBe(30)
    expect(liveWorkedMinutes(record, now)).toBe(10)
    expect(displayedNetMinutes(record, now)).toBe(10)
    expect(displayedBreakMinutes(record, now)).toBe(30)
    expect(todayNetMinutes([record], now)).toBe(10)

    const completed = { ...record, punchOutAt: now, netMinutes: 20, breakMinutes: 5, breaks: [] }
    expect(displayedNetMinutes(completed, now)).toBe(20)
    expect(displayedBreakMinutes(completed, now)).toBe(5)
    expect(todayNetMinutes([record, completed], now)).toBe(30)
  })

  it("never treats an absent record as an open shift", () => {
    const absent = { punchInAt: null, punchOutAt: null }
    expect(isOpenShift(absent)).toBe(false)

    const record = {
      id: "absent",
      employeeId: "employee",
      employeeName: "Missing",
      recordDate: "2026-03-10",
      punchInAt: null,
      punchOutAt: null,
      breakMinutes: 0,
      netMinutes: 0,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      status: "absent",
      notes: "",
      breaks: []
    } as any

    expect(activeBreakMinutes(record, Date.now())).toBe(0)
    expect(totalBreakMinutes([record], Date.now())).toBe(0)
    expect(liveWorkedMinutes(record, Date.now())).toBe(0)
  })
})
