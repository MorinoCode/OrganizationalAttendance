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
    prepare: (sql: string) => { get: (...params: unknown[]) => any; run: (...params: unknown[]) => unknown }
  }
  closeDatabase: () => void
}
const repositories = require("../src/main/db/repositories.cjs")
const punchPhotos = require("../src/main/punchPhotos.cjs")

const SAMPLE_JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="

const tempDirs: string[] = []

function freshTempDb(): string {
  database.closeDatabase()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hozor-photos-"))
  tempDirs.push(dir)
  database.initDatabaseFromFile(path.join(dir, "hozor_ghiab.db"))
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

describe("employee PIN protection", () => {
  it("validates 4-digit PINs, normalizes Persian/Arabic numerals, and enforces PIN on kiosk actions", () => {
    freshTempDb()

    expectCode(
      () =>
        repositories.saveEmployee(
          { fullName: "Reza", employeeCode: "EMP-10", salaryType: "hourly", baseRateMinor: 5000, pin: "123" },
          "admin"
        ),
      "invalid_employee_pin"
    )

    const emp = repositories.saveEmployee(
      { fullName: "Reza", employeeCode: "EMP-10", salaryType: "hourly", baseRateMinor: 5000, pin: "۱۲۳۴" },
      "admin"
    )
    expect(emp.hasPin).toBe(true)
    expect((emp as Record<string, unknown>).pin_hash).toBeUndefined()
    expect(repositories.listPublicEmployees()[0].hasPin).toBe(true)

    const start = new Date(2026, 11, 1, 8, 0, 0).getTime()
    expectCode(() => repositories.punchIn(emp.id, { now: start }), "employee_pin_required")
    expectCode(() => repositories.punchIn(emp.id, { now: start, pin: "9999" }), "invalid_employee_pin")

    const open = repositories.punchIn(emp.id, { now: start, pin: "1234" })
    expect(open.status).toBe("present")

    expectCode(() => repositories.startBreak(emp.id, { now: start + 60_000, pin: "0000" }), "invalid_employee_pin")
    const onBreak = repositories.startBreak(emp.id, { now: start + 60_000, pin: "١٢٣٤" })
    expect(onBreak.status).toBe("on_break")

    expectCode(() => repositories.endBreak(emp.id, { now: start + 120_000 }), "employee_pin_required")
    repositories.endBreak(emp.id, { now: start + 120_000, pin: "1234" })

    expectCode(() => repositories.punchOut(emp.id, { now: start + 3_600_000, pin: "1111" }), "invalid_employee_pin")
    const finished = repositories.punchOut(emp.id, { now: start + 3_600_000, pin: "1234" })
    expect(finished.status).toBe("completed")

    const kept = repositories.saveEmployee(
      { id: emp.id, fullName: "Reza Updated", employeeCode: "EMP-10", salaryType: "hourly", baseRateMinor: 5000, pin: "" },
      "admin"
    )
    expect(kept.hasPin).toBe(true)

    const cleared = repositories.saveEmployee(
      { id: emp.id, fullName: "Reza Updated", employeeCode: "EMP-10", salaryType: "hourly", baseRateMinor: 5000, clearPin: true },
      "admin"
    )
    expect(cleared.hasPin).toBe(false)
  })

  it("starts a new shift today even if a past day has an unclosed open shift", () => {
    const dir = freshTempDb()
    const emp = repositories.saveEmployee(
      { fullName: "Mersad", employeeCode: "EMP-15", salaryType: "hourly", baseRateMinor: 5000, pin: "1234" },
      "admin"
    )
    const now = Date.now()
    const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000
    const oldOpen = repositories.punchIn(emp.id, { now: fiveDaysAgo, pin: "1234" })
    expect(oldOpen.punchOutAt).toBeNull()

    const todayShift = repositories.punchIn(emp.id, { now, pin: "1234", photoDataUrl: SAMPLE_JPEG_DATA_URL })
    expect(todayShift.id).not.toBe(oldOpen.id)
    expect(todayShift.status).toBe("present")
    expect(todayShift.punchInPhoto).toBeTruthy()
    expect(punchPhotos.readPunchPhotoDataUrl(dir, todayShift.punchInPhoto)).toBe(SAMPLE_JPEG_DATA_URL)

    const todayRows = repositories.todayRecords(emp.id)
    expect(todayRows).toHaveLength(1)
    expect(todayRows[0].id).toBe(todayShift.id)

    const finishedToday = repositories.punchOut(emp.id, { now: now + 60_000, pin: "1234", photoDataUrl: SAMPLE_JPEG_DATA_URL })
    expect(finishedToday.id).toBe(todayShift.id)
    expect(finishedToday.status).toBe("completed")
  })
})

describe("punch webcam photos and 2-month auto-cleanup", () => {
  it("saves start/end shift photos on disk, serves them safely, and deletes files when record is removed", () => {
    const dir = freshTempDb()
    const emp = repositories.saveEmployee(
      { fullName: "Sara", employeeCode: "EMP-20", salaryType: "hourly", baseRateMinor: 5000 },
      "admin"
    )
    const start = new Date(2026, 11, 1, 9, 0, 0).getTime()
    const inRecord = repositories.punchIn(emp.id, { now: start, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    expect(inRecord.punchInPhoto).toMatch(/^2026-12\/att-.*_in\.jpg$/)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, inRecord.punchInPhoto)).toBe(SAMPLE_JPEG_DATA_URL)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, "../hozor_ghiab.db")).toBeNull()

    const outRecord = repositories.punchOut(emp.id, { now: start + 4 * 3600_000, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    expect(outRecord.punchOutPhoto).toMatch(/^2026-12\/att-.*_out\.jpg$/)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, outRecord.punchOutPhoto)).toBe(SAMPLE_JPEG_DATA_URL)

    repositories.deleteAttendance(outRecord.id, "admin")
    expect(punchPhotos.readPunchPhotoDataUrl(dir, inRecord.punchInPhoto)).toBeNull()
    expect(punchPhotos.readPunchPhotoDataUrl(dir, outRecord.punchOutPhoto)).toBeNull()
  })

  it("prunes photos older than 60 days while preserving recent photos", () => {
    const dir = freshTempDb()
    const emp = repositories.saveEmployee(
      { fullName: "Noor", employeeCode: "EMP-30", salaryType: "hourly", baseRateMinor: 5000 },
      "admin"
    )

    const now = new Date(2026, 11, 1, 12, 0, 0).getTime()
    const oldStart = now - 65 * 24 * 60 * 60 * 1000
    const recentStart = now - 10 * 24 * 60 * 60 * 1000

    const oldIn = repositories.punchIn(emp.id, { now: oldStart, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    const oldOut = repositories.punchOut(emp.id, { now: oldStart + 8 * 3600_000, photoDataUrl: SAMPLE_JPEG_DATA_URL })

    const recentIn = repositories.punchIn(emp.id, { now: recentStart, photoDataUrl: SAMPLE_JPEG_DATA_URL })
    const recentOut = repositories.punchOut(emp.id, { now: recentStart + 8 * 3600_000, photoDataUrl: SAMPLE_JPEG_DATA_URL })

    const orphanPath = path.join(punchPhotos.photosRoot(dir), "2026-01", "orphan_in.jpg")
    fs.mkdirSync(path.dirname(orphanPath), { recursive: true })
    fs.writeFileSync(orphanPath, "old")
    const pastDate = new Date(now - 70 * 24 * 60 * 60 * 1000)
    fs.utimesSync(orphanPath, pastDate, pastDate)

    const pruned = punchPhotos.pruneExpiredPhotos({
      userDataPath: dir,
      db: database.getDb(),
      retentionDays: 60,
      now
    })

    expect(pruned.removedDbRefs).toBe(2)
    expect(pruned.removedFiles).toBeGreaterThanOrEqual(3)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, oldIn.punchInPhoto)).toBeNull()
    expect(punchPhotos.readPunchPhotoDataUrl(dir, oldOut.punchOutPhoto)).toBeNull()
    expect(fs.existsSync(orphanPath)).toBe(false)

    expect(punchPhotos.readPunchPhotoDataUrl(dir, recentIn.punchInPhoto)).toBe(SAMPLE_JPEG_DATA_URL)
    expect(punchPhotos.readPunchPhotoDataUrl(dir, recentOut.punchOutPhoto)).toBe(SAMPLE_JPEG_DATA_URL)

    const rows = repositories.listAttendance({ employeeId: emp.id })
    const oldRow = rows.find((row: { id: string }) => row.id === oldOut.id)
    const recentRow = rows.find((row: { id: string }) => row.id === recentOut.id)
    expect(oldRow?.punchInPhoto).toBeNull()
    expect(oldRow?.punchOutPhoto).toBeNull()
    expect(recentRow?.punchInPhoto).toBe(recentIn.punchInPhoto)
    expect(recentRow?.punchOutPhoto).toBe(recentOut.punchOutPhoto)
  })
})
