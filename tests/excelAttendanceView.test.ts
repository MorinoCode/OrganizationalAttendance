import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

const require = createRequire(import.meta.url)
const { attendanceExportView } = require("../src/main/excelExport.cjs")

describe("attendance export view", () => {
  it("exports an open on-break shift with its running break counted once", () => {
    const now = 1_800_000_000_000
    const record = {
      punchInAt: now - 40 * 60_000,
      punchOutAt: null,
      netMinutes: 40,
      breakMinutes: 0,
      breaks: [{ breakStartAt: now - 30 * 60_000, breakEndAt: null }]
    }

    expect(attendanceExportView(record, now)).toEqual({ netMinutes: 10, breakMinutes: 30 })
  })

  it("keeps completed and absent records on their stored values", () => {
    const completed = { punchInAt: 1, punchOutAt: 2, netMinutes: 20, breakMinutes: 5, breaks: [] }
    expect(attendanceExportView(completed)).toEqual({ netMinutes: 20, breakMinutes: 5 })

    const absent = { punchInAt: null, punchOutAt: null, netMinutes: 0, breakMinutes: 0, breaks: [] }
    expect(attendanceExportView(absent)).toEqual({ netMinutes: 0, breakMinutes: 0 })
  })
})
