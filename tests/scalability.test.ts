import { createRequire } from "node:module"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

const require = createRequire(import.meta.url)
const database = require("../src/main/db/index.cjs") as {
  initDatabaseFromFile: (filePath: string) => unknown
  closeDatabase: () => void
  getDb: () => {
    exec: (sql: string) => void
    prepare: (sql: string) => {
      get: (...params: unknown[]) => any
      all: (...params: unknown[]) => any[]
      run: (...params: unknown[]) => any
    }
  }
}
const repositories = require("../src/main/db/repositories.cjs")

const TODAY = "2026-03-10"
const BULK_COUNT = 33_010

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

function localKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function resetDatabase(): void {
  const db = database.getDb()
  db.exec("DELETE FROM break_logs")
  db.exec("DELETE FROM attendance_records")
  db.exec("DELETE FROM payslips")
  db.exec("DELETE FROM employees")
  db.exec("DELETE FROM audit_logs")
}

function seedEmployee(): any {
  const employee = repositories.saveEmployee(
    { fullName: "Bulk Employee", employeeCode: "BULK-1", department: "Operations", salaryType: "hourly", baseRateMinor: 5000 },
    "test"
  )
  database.getDb().prepare("UPDATE employees SET created_at = ? WHERE id = ?").run("2026-01-01T12:00:00.000Z", employee.id)
  return employee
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

describe("large attendance ranges", () => {
  it("loads more than the SQLite variable limit, keeps break logs, and returns only real open shifts", { timeout: 30_000 }, () => {
    const employee = seedEmployee()
    const db = database.getDb()
    const insert = db.prepare(`
      INSERT INTO attendance_records (
        id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes,
        late_minutes, early_leave_minutes, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'completed', '', ?, ?)
    `)
    const nowIso = new Date().toISOString()

    db.exec("BEGIN")
    for (let index = 0; index < BULK_COUNT; index += 1) {
      const date = new Date(2025, 3, 1)
      date.setDate(date.getDate() + Math.floor(index / 100))
      const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 8, 0, 0).getTime()
      const withBreak = index === 0
      insert.run(
        `bulk-${index}`,
        employee.id,
        localKey(date),
        start,
        start + 8 * 60 * 60 * 1000,
        withBreak ? 30 : 0,
        withBreak ? 450 : 480,
        nowIso,
        nowIso
      )
    }
    db.prepare(`
      INSERT INTO break_logs (id, attendance_id, break_start_at, break_end_at, duration_minutes)
      VALUES (?, ?, ?, ?, ?)
    `).run("bulk-break", "bulk-0", new Date(2025, 3, 1, 12, 0, 0).getTime(), new Date(2025, 3, 1, 12, 30, 0).getTime(), 30)

    const openStart = new Date(2026, 2, 9, 8, 0, 0).getTime()
    db.prepare(`
      INSERT INTO attendance_records (
        id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes,
        late_minutes, early_leave_minutes, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, NULL, 0, 0, 0, 0, 'present', '', ?, ?)
    `).run("open-yesterday", employee.id, "2026-03-09", openStart, nowIso, nowIso)
    db.prepare(`
      INSERT INTO attendance_records (
        id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes,
        late_minutes, early_leave_minutes, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, NULL, 0, 0, 0, 0, 'absent', '', ?, ?)
    `).run("absent-yesterday", employee.id, "2026-03-09", nowIso, nowIso)
    db.exec("COMMIT")

    // This is the print/report path: an unpaged list for a full year. Before the
    // chunked IN clause it built 33k placeholders and failed at prepare time.
    const rows = repositories.listAttendance({ fromDate: "2025-03-11", toDate: "2026-03-09" })
    expect(rows).toHaveLength(BULK_COUNT + 2)
    const bulkRows = rows.filter((row: { id: string }) => row.id.startsWith("bulk-"))
    expect(bulkRows).toHaveLength(BULK_COUNT)
    expect(bulkRows.reduce((total: number, row: { netMinutes: number }) => total + row.netMinutes, 0)).toBe(
      BULK_COUNT * 480 - 30 // the first row has a 30-minute break and a 450-minute net
    )

    const withBreak = rows.find((row: { id: string }) => row.id === "bulk-0")
    expect(withBreak).toMatchObject({ breakMinutes: 30, netMinutes: 450, status: "completed" })
    expect(withBreak.breaks).toHaveLength(1)
    expect(withBreak.breaks[0]).toMatchObject({ durationMinutes: 30 })

    const open = rows.find((row: { id: string }) => row.id === "open-yesterday")
    expect(open).toMatchObject({ punchOutAt: null, status: "present" })

    const insights = repositories.dashboardInsights({ today: TODAY, months: 12 })
    expect(insights.openShifts).toHaveLength(1)
    expect(insights.openShifts[0]).toMatchObject({
      id: "open-yesterday",
      employeeId: employee.id,
      punchOutAt: null
    })
    expect(insights.openShifts.some((row: { id: string }) => row.id === "absent-yesterday")).toBe(false)
    expect(insights.departmentCosts).toEqual([])
  })
})
