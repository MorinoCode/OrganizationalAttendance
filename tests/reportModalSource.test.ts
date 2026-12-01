import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

describe("employee report modal", () => {
  it("keeps the summary inside the print-only section and uses one Escape handler", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/renderer/components/EmployeeReportModal.tsx"),
      "utf8"
    )
    const printIndex = source.indexOf("print-only-section")
    const summaryIndex = source.indexOf('t("payroll.workedDays")')

    expect(printIndex).toBeGreaterThan(-1)
    expect(summaryIndex).toBeGreaterThan(printIndex)
    expect(source.match(/event\.key === "Escape"/g) ?? []).toHaveLength(1)
  })
})
