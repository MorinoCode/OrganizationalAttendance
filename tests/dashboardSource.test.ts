import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

describe("dashboard data loading", () => {
  it("uses dashboardInsights.openShifts instead of fetching a year of attendance records", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/renderer/components/DashboardOverview.tsx"),
      "utf8"
    )

    expect(source).not.toMatch(/attendance\.list/)
    expect(source).not.toMatch(/fromDate:\s*addDays\(today,\s*-365\)/)
    expect(source).toContain("insights?.openShifts")
    expect(source).toContain("todayNetMinutes")
  })
})
