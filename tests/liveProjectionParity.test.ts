import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

import { displayedBreakMinutes, displayedNetMinutes } from "../src/renderer/services/liveAttendance"

const require = createRequire(import.meta.url)
const { attendanceExportView } = require("../src/main/excelExport.cjs")

describe("live attendance projection parity", () => {
  it("agrees between the renderer and the attendance Excel exporter", () => {
    const now = 1_800_000_000_000
    const open = {
      punchInAt: now - 40 * 60_000,
      punchOutAt: null,
      netMinutes: 40,
      breakMinutes: 0,
      breaks: [{ breakStartAt: now - 30 * 60_000, breakEndAt: null }]
    }

    expect(attendanceExportView(open, now)).toEqual({
      netMinutes: displayedNetMinutes(open as any, now),
      breakMinutes: displayedBreakMinutes(open as any, now)
    })
  })
})
