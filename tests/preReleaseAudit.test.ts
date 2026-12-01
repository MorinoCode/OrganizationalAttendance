import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { afterEach, describe, expect, it } from "vitest"

const require = createRequire(import.meta.url)
const database = require("../src/main/db/index.cjs") as {
  initDatabaseFromFile: (filePath: string) => unknown
  getDb: () => {
    exec: (sql: string) => void
    prepare: (sql: string) => { get: (...params: unknown[]) => any; all: (...params: unknown[]) => any[]; run: (...params: unknown[]) => unknown }
  }
  closeDatabase: () => void
}
const schema = require("../src/main/db/schema.cjs") as {
  SCHEMA_VERSION: number
  MIGRATIONS: Array<{ version: number; sql: string }>
}
const repositories = require("../src/main/db/repositories.cjs")
const backup = require("../src/main/backup.cjs")
const punchPhotos = require("../src/main/punchPhotos.cjs")
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite")

const SAMPLE_JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="

const tempDirs: string[] = []

function makeTempDir(prefix = "hozor-audit-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
    return
  }
  throw new Error(`Expected "${code}" but nothing was thrown`)
}

afterEach(() => {
  database.closeDatabase()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("pre-release migration upgrade matrix", () => {
  it.each([1, 2, 3, 4, 5, 6])("upgrades cleanly from schema v%i to v7 preserving existing employees, attendance and payslips", fromVersion => {
    const dir = makeTempDir("hozor-v-up-")
    const file = path.join(dir, `from-v${fromVersion}.db`)
    const legacy = new DatabaseSync(file)

    for (const migration of schema.MIGRATIONS) {
      if (migration.version <= fromVersion) {
        legacy.exec(migration.sql)
      }
    }

    legacy
      .prepare(
        "INSERT INTO company_settings (id, company_name, owner_name, owner_role, admin_password_hash, currency, currency_decimals, default_daily_hours, standard_work_days, overtime_multiplier, is_configured, logo_path, updated_at) VALUES (1, 'Audit Co', 'Owner', 'CEO', 'hash', 'KWD', 3, 8, 26, 1.25, 1, NULL, ?)"
      )
      .run("2026-01-01T00:00:00.000Z")

    legacy
      .prepare(
        "INSERT INTO employees (id, full_name, employee_code, phone, department, salary_type, base_rate_minor, is_active, created_at, updated_at) VALUES ('emp-old-1', 'Tariq', 'T-1', '', 'Ops', 'hourly', 4000, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
      )
      .run()

    legacy
      .prepare(
        "INSERT INTO attendance_records (id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes, status, notes, created_at, updated_at) VALUES ('att-old-1', 'emp-old-1', '2026-10-01', 1790841600000, 1790870400000, 0, 480, 'completed', '', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')"
      )
      .run()

    legacy
      .prepare(
        "INSERT INTO payslips (id, number, employee_id, employee_name, employee_code, salary_type, base_rate_minor, period_start, period_end, net_amount_minor, created_at, updated_at) VALUES ('ps-old-1', 'PS-2026-0001', 'emp-old-1', 'Tariq', 'T-1', 'hourly', 4000, '2026-10-01', '2026-10-31', 100000, '2026-10-31T00:00:00.000Z', '2026-10-31T00:00:00.000Z')"
      )
      .run()

    legacy.exec(`PRAGMA user_version = ${fromVersion}`)
    legacy.close()

    database.initDatabaseFromFile(file)
    const userVersion = Number(database.getDb().prepare("PRAGMA user_version").get().user_version)
    expect(userVersion).toBe(schema.SCHEMA_VERSION)

    const emps = repositories.listEmployees()
    expect(emps).toHaveLength(1)
    expect(emps[0].fullName).toBe("Tariq")
    expect(emps[0].hasPin).toBe(false)

    const att = repositories.listAttendance({ employeeId: "emp-old-1" })
    expect(att).toHaveLength(1)
    expect(att[0].punchInPhoto).toBeNull()
    expect(att[0].punchOutPhoto).toBeNull()

    const slips = repositories.listPayslips()
    expect(slips).toHaveLength(1)

    const now = Date.now()
    const punched = repositories.punchIn("emp-old-1", { now, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    expect(punched.punchInPhoto).toBeTruthy()
  })
})

describe("pre-release backup/restore, multi-shift, and photo security checks", () => {
  it("preserves employee PINs across JSON export and restore and accepts legacy JSON backups without PINs", () => {
    const dir = makeTempDir()
    database.initDatabaseFromFile(path.join(dir, "hozor_ghiab.db"))
    const emp = repositories.saveEmployee(
      { fullName: "Ali", employeeCode: "A-1", salaryType: "hourly", baseRateMinor: 5000, pin: "5678" },
      "admin"
    )
    const exportPath = path.join(dir, "backup-v7.json")
    backup.exportToFile(exportPath)

    repositories.saveEmployee(
      { id: emp.id, fullName: "Ali", employeeCode: "A-1", salaryType: "hourly", baseRateMinor: 5000, clearPin: true },
      "admin"
    )
    expect(repositories.getEmployee(emp.id).hasPin).toBe(false)

    backup.restoreFromFile(exportPath, "admin")
    const restored = repositories.getEmployee(emp.id)
    expect(restored.hasPin).toBe(true)

    const now = Date.now()
    expectCode(() => repositories.punchIn(emp.id, { now, pin: "1111" }), "invalid_employee_pin")
    const record = repositories.punchIn(emp.id, { now, pin: "5678" })
    expect(record.status).toBe("present")

    const legacyPayload = backup.buildBackup()
    delete legacyPayload.data.employees[0].pinHash
    delete legacyPayload.data.attendance[0].punchInPhoto
    delete legacyPayload.data.attendance[0].punchOutPhoto
    const legacyPath = path.join(dir, "legacy.json")
    fs.writeFileSync(legacyPath, JSON.stringify(legacyPayload))
    backup.restoreFromFile(legacyPath, "admin")
    expect(repositories.getEmployee(emp.id).hasPin).toBe(false)
  })

  it("handles multiple shifts in one day with PINs, breaks, photos, and exact attendance aggregation", () => {
    const dir = makeTempDir()
    database.initDatabaseFromFile(path.join(dir, "hozor_ghiab.db"))
    const emp = repositories.saveEmployee(
      { fullName: "Laila", employeeCode: "L-1", salaryType: "hourly", baseRateMinor: 6000, pin: "2468" },
      "admin"
    )

    const dayStart = new Date(2026, 11, 1, 8, 0, 0).getTime()
    const shift1In = repositories.punchIn(emp.id, { now: dayStart, pin: "2468", photoDataUrl: SAMPLE_JPEG_DATA_URL })
    repositories.startBreak(emp.id, { now: dayStart + 2 * 3600_000, pin: "2468" })
    repositories.endBreak(emp.id, { now: dayStart + 2 * 3600_000 + 15 * 60_000, pin: "2468" })
    const shift1Out = repositories.punchOut(emp.id, { now: dayStart + 4 * 3600_000, pin: "2468", photoDataUrl: SAMPLE_JPEG_DATA_URL })

    expect(shift1Out.netMinutes).toBe(225)
    expect(shift1Out.breakMinutes).toBe(15)
    expect(shift1Out.punchInPhoto).toBe(shift1In.punchInPhoto)
    expect(shift1Out.punchOutPhoto).toBeTruthy()

    const shift2In = repositories.punchIn(emp.id, { now: dayStart + 6 * 3600_000, pin: "2468", photoDataUrl: SAMPLE_JPEG_DATA_URL })
    const shift2Out = repositories.punchOut(emp.id, { now: dayStart + 10 * 3600_000, pin: "2468", photoDataUrl: SAMPLE_JPEG_DATA_URL })

    expect(shift2In.id).not.toBe(shift1In.id)
    expect(shift2Out.netMinutes).toBe(240)

    const summary = repositories.aggregateAttendance({
      employeeId: emp.id,
      fromDate: "2026-12-01",
      toDate: "2026-12-01",
      dailyHours: 8
    })
    expect(summary.workedDays).toBe(1)
    expect(summary.workedMinutes).toBe(465)
    expect(summary.breakMinutes).toBe(15)
  })

  it("rejects malicious or oversized photo payloads and protects boundary at 59 vs 61 days", () => {
    const dir = makeTempDir()
    database.initDatabaseFromFile(path.join(dir, "hozor_ghiab.db"))
    const emp = repositories.saveEmployee(
      { fullName: "Security Test", employeeCode: "SEC-1", salaryType: "hourly", baseRateMinor: 5000 },
      "admin"
    )

    expectCode(
      () => repositories.punchIn(emp.id, { now: Date.now(), photoDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }),
      "invalid_photo"
    )
    const oversized = `data:image/jpeg;base64,${Buffer.alloc(600 * 1024, 1).toString("base64")}`
    expectCode(
      () => repositories.punchIn(emp.id, { now: Date.now(), photoDataUrl: oversized }),
      "invalid_photo"
    )

    const now = new Date(2026, 11, 1, 12, 0, 0).getTime()
    const dayMs = 24 * 60 * 60 * 1000
    const boundaryIn = repositories.punchIn(emp.id, { now: now - 59 * dayMs, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    const boundaryOut = repositories.punchOut(emp.id, { now: now - 59 * dayMs + 3600_000, photoDataUrl: SAMPLE_JPEG_DATA_URL })

    const mixedIn = repositories.punchIn(emp.id, { now: now - 61 * dayMs, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    const mixedOut = repositories.punchOut(emp.id, { now: now - 59 * dayMs + 7200_000, photoDataUrl: SAMPLE_JPEG_DATA_URL })

    const pruned = punchPhotos.pruneExpiredPhotos({ userDataPath: dir, db: database.getDb(), retentionDays: 60, now })
    expect(pruned.removedDbRefs).toBe(1)

    expect(punchPhotos.readPunchPhotoDataUrl(dir, boundaryIn.punchInPhoto)).toBe(SAMPLE_JPEG_DATA_URL)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, boundaryOut.punchOutPhoto)).toBe(SAMPLE_JPEG_DATA_URL)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, mixedIn.punchInPhoto)).toBeNull()
    expect(punchPhotos.readPunchPhotoDataUrl(dir, mixedOut.punchOutPhoto)).toBe(SAMPLE_JPEG_DATA_URL)
  })
})
