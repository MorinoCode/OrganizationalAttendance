import React, { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Camera, ChevronLeft, ChevronRight, Edit3, FileSpreadsheet, Loader2, Printer, Trash2, X } from "lucide-react"

import { api } from "../services/api"
import { errorKey, isApiError } from "../services/errors"
import { exportAttendanceExcel } from "../services/excel"
import { addDays, DatePreset, formatDate, formatDuration, formatTime, getPresetDateRange, todayKey } from "../services/date"
import { displayedBreakMinutes, displayedNetMinutes } from "../services/liveAttendance"
import { AttendanceRecord, AttendanceSummary, CompanySettings, Employee, ExportProgress, Language } from "../types"
import { AttendanceCorrectionModal } from "../components/AttendanceCorrectionModal"
import { ConfirmDialog } from "../components/ConfirmDialog"
import { FeedbackBanner, FeedbackTone } from "../components/FeedbackBanner"
import { LocalizedDateInput } from "../components/LocalizedTemporalInput"
import { ShiftPhotosModal } from "../components/ShiftPhotosModal"

interface AttendanceReportsPageProps {
  settings: CompanySettings
  onSessionEnded: (message: string) => void
}

const PAGE_SIZE = 50

export const AttendanceReportsPage: React.FC<AttendanceReportsPageProps> = ({ settings, onSessionEnded }) => {
  const { t, i18n } = useTranslation()
  const lang = (i18n.language || "ar") as Language

  const [employees, setEmployees] = useState<Employee[]>([])
  const [records, setRecords] = useState<AttendanceRecord[]>([])
  const [printRecords, setPrintRecords] = useState<AttendanceRecord[] | null>(null)
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [summary, setSummary] = useState<AttendanceSummary | null>(null)
  const [employeeId, setEmployeeId] = useState("")
  const [fromDate, setFromDate] = useState(() => addDays(todayKey(), -30))
  const [toDate, setToDate] = useState(() => todayKey())
  const [activePreset, setActivePreset] = useState<DatePreset | null>("last30Days")
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<AttendanceRecord | null>(null)
  const [viewingPhotos, setViewingPhotos] = useState<AttendanceRecord | null>(null)
  const [deleting, setDeleting] = useState<AttendanceRecord | null>(null)
  const [deletingBusy, setDeletingBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ tone: FeedbackTone; message: string } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const exportIdRef = useRef<string | null>(null)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    try {
      return api.exporter.onProgress(progress => {
        if (exportIdRef.current === progress.id) setExportProgress(progress)
      })
    } catch {
      return undefined
    }
  }, [])

  const handleError = useCallback(
    (caught: unknown) => {
      if (isApiError(caught) && caught.code === "unauthorized") {
        onSessionEnded(t("admin.sessionExpired"))
        return
      }
      setFeedback({ tone: "error", message: t(errorKey(caught)) })
    },
    [onSessionEnded, t]
  )

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const filter = { employeeId: employeeId || undefined, fromDate, toDate }
      const [result, aggregate] = await Promise.all([
        api.attendance.page({ ...filter, page, pageSize: PAGE_SIZE }),
        api.attendance.aggregate({ ...filter, dailyHours: settings.defaultDailyHours })
      ])
      setRecords(result.rows)
      setTotal(result.total)
      setSummary(aggregate)
    } catch (caught) {
      handleError(caught)
    } finally {
      setLoading(false)
    }
  }, [employeeId, fromDate, page, settings.defaultDailyHours, toDate, handleError])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    let active = true
    const loadEmployees = async () => {
      try {
        const list = await api.employees.list(true)
        if (active) setEmployees(list)
      } catch (caught) {
        if (active) handleError(caught)
      }
    }
    void loadEmployees()
    return () => {
      active = false
    }
  }, [handleError])

  const selectedEmployee = employees.find(employee => employee.id === employeeId)
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const workedDays = summary?.workedDays ?? 0
  const openRecords = summary?.openRecords ?? 0
  const totalMinutes = summary?.workedMinutes ?? 0
  const totalBreaks = summary?.breakMinutes ?? 0

  const handleExport = async () => {
    const id = crypto.randomUUID()
    exportIdRef.current = id
    setExportProgress({ id, written: 0, total })
    setExporting(true)
    try {
      const result = await exportAttendanceExcel(
        { employeeId: employeeId || undefined, fromDate, toDate },
        settings,
        {
          id,
          fromDate,
          toDate,
          employee: selectedEmployee,
          title: selectedEmployee
            ? `${settings.companyName} — ${selectedEmployee.fullName}`
            : `${settings.companyName} — ${t("attendance.sheetName")}`
        }
      )
      if (result.canceled) {
        setFeedback({ tone: "info", message: t("common.exportCanceled") })
      } else {
        setFeedback({ tone: "success", message: t("common.exportSaved", { path: result.filePath }) })
      }
    } catch (caught) {
      handleError(caught)
    } finally {
      exportIdRef.current = null
      setExportProgress(null)
      setExporting(false)
    }
  }

  const handleCancelExport = async () => {
    if (!exportIdRef.current) return
    try {
      await api.exporter.cancel(exportIdRef.current)
    } catch (caught) {
      handleError(caught)
    }
  }

  const handlePrint = async () => {
    try {
      const rows = await api.attendance.list({ employeeId: employeeId || undefined, fromDate, toDate })
      setPrintRecords(rows)
      await new Promise(resolve => window.setTimeout(resolve, 100))
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        setPrintRecords(null)
        window.removeEventListener("afterprint", cleanup)
      }
      window.addEventListener("afterprint", cleanup)
      window.setTimeout(cleanup, 5000)
      window.print()
    } catch (caught) {
      handleError(caught)
    }
  }

  const handleDelete = async () => {
    if (!deleting || deletingBusy) return
    setDeletingBusy(true)
    try {
      await api.attendance.remove(deleting.id)
      setDeleting(null)
      if (records.length === 1 && page > 1) {
        setPage(current => current - 1)
      } else {
        await load()
      }
    } catch (caught) {
      setDeleting(null)
      handleError(caught)
    } finally {
      setDeletingBusy(false)
    }
  }

  return (
    <div className="space-y-6">
      {feedback && <FeedbackBanner tone={feedback.tone} message={feedback.message} onClose={() => setFeedback(null)} />}

      <div className="panel overflow-hidden no-print">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[color:var(--line)] px-6 pb-5 pt-5">
          <div>
            <p className="eyebrow">{t("admin.dashboard")}</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-[#f4ece0]">
              {selectedEmployee ? `${t("employees.employeeReportTitle")}: ${selectedEmployee.fullName}` : t("admin.attendance")}
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              {t("attendance.summaryLine", {
                days: workedDays,
                hours: formatDuration(totalMinutes, t("common.hours"), t("common.minutes")),
                breaks: totalBreaks
              })}
            </p>
            {openRecords > 0 && (
              <p className="mt-1 text-[0.68rem] text-[#e6b276]">
                {t("attendance.summaryClosedOnly")}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={total === 0 || exporting}
              className="btn border border-[rgba(70,195,159,0.4)] bg-[rgba(43,166,136,0.18)] text-[#78dcbc] hover:bg-[rgba(43,166,136,0.3)]"
            >
              <FileSpreadsheet className="h-4 w-4" aria-hidden />
              <span>{t("attendance.exportExcel")}</span>
            </button>
            <button
              type="button"
              onClick={() => void handlePrint()}
              disabled={total === 0}
              className="btn btn-ghost"
            >
              <Printer className="h-4 w-4 text-blue-400" aria-hidden />
              <span>{t("attendance.exportPdf")}</span>
            </button>
          </div>
        </div>

        {exporting && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--line)] bg-[rgba(214,171,91,0.07)] px-6 py-2.5 text-xs text-[#e6c98a]">
            <span className="flex items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              {t("common.exporting", {
                written: exportProgress?.written ?? 0,
                total: exportProgress?.total || total
              })}
            </span>
            <button
              type="button"
              onClick={() => void handleCancelExport()}
              className="btn btn-ghost px-2.5 py-1 text-[11px]"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
              <span>{t("common.cancelExport")}</span>
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 border-b border-[color:var(--line)] bg-[rgba(255,246,230,0.02)] px-6 py-2.5">
          <span className="text-xs text-[#8d8275]">{t("common.quickPresets")}:</span>
          {(["thisMonth", "lastMonth", "thisWeek", "last30Days"] as const).map(preset => {
            const isSelected = activePreset === preset
            return (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  const r = getPresetDateRange(preset)
                  setActivePreset(preset)
                  setFromDate(r.start)
                  setToDate(r.end)
                  setPage(1)
                }}
                className={`rounded-lg border px-3 py-1 text-xs font-medium transition-colors ${
                  isSelected
                    ? "border-[rgba(214,171,91,0.5)] bg-[rgba(214,171,91,0.18)] text-[#f8efd8]"
                    : "border-[color:var(--line)] bg-[rgba(255,246,230,0.04)] text-[#c8beaf] hover:bg-[rgba(255,246,230,0.08)] hover:text-[#f4ece0]"
                }`}
              >
                {t(`common.presets.${preset}`)}
              </button>
            )
          })}
        </div>

        <div className="grid grid-cols-1 gap-4 px-6 py-5 md:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-400" htmlFor="filter-employee">
              {t("attendance.filterByEmployee")}
            </label>
            <select
              id="filter-employee"
              value={employeeId}
              onChange={event => {
                setEmployeeId(event.target.value)
                setPage(1)
              }}
              style={{ colorScheme: "dark", backgroundColor: "#14110d" }}
              className="w-full rounded-xl border border-[color:var(--line)] bg-[#14110d] px-4 py-2.5 text-sm text-[#f4ece0] focus:border-[rgba(214,171,91,0.6)] focus:outline-none [color-scheme:dark]"
            >
              <option value="" style={{ backgroundColor: "#14110d", color: "#f4ece0" }} className="bg-[#14110d] text-[#f4ece0]">{t("attendance.allEmployees")}</option>
              {employees.map(employee => (
                <option key={employee.id} value={employee.id} style={{ backgroundColor: "#14110d", color: "#f4ece0" }} className="bg-[#14110d] text-[#f4ece0]">
                  {employee.fullName} ({employee.employeeCode})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-400" htmlFor="filter-from">
              {t("attendance.fromDate")}
            </label>
            <LocalizedDateInput
              id="filter-from"
              value={fromDate}
              lang={lang}
              onChange={value => {
                setFromDate(value)
                setActivePreset(null)
                setPage(1)
              }}
              className="w-full rounded-xl border border-[color:var(--line)] bg-[rgba(255,246,230,0.045)] px-4 py-2.5 text-sm text-[#f4ece0] focus:border-[rgba(214,171,91,0.6)] focus:outline-none"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-400" htmlFor="filter-to">
              {t("attendance.toDate")}
            </label>
            <LocalizedDateInput
              id="filter-to"
              value={toDate}
              lang={lang}
              onChange={value => {
                setToDate(value)
                setActivePreset(null)
                setPage(1)
              }}
              className="w-full rounded-xl border border-[color:var(--line)] bg-[rgba(255,246,230,0.045)] px-4 py-2.5 text-sm text-[#f4ece0] focus:border-[rgba(214,171,91,0.6)] focus:outline-none"
            />
          </div>
        </div>

        {openRecords > 0 && (
          <p className="mx-6 mb-5 rounded-xl border border-[rgba(216,149,78,0.32)] bg-[rgba(216,149,78,0.1)] p-3 text-xs text-[#e6b276]">
            {t("attendance.openShiftsWarning", { count: openRecords })}
          </p>
        )}
      </div>

      <div className="print-only-section panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--line)] bg-[rgba(11,10,8,0.55)] p-6">
          <div>
            <h3 className="text-lg font-bold text-slate-100">{settings.companyName}</h3>
            <p className="text-xs text-slate-400">
              {selectedEmployee
                ? `${t("employees.employeeReportTitle")}: ${selectedEmployee.fullName} (${selectedEmployee.employeeCode})`
                : t("attendance.filterByDateRange")}{" "}
              · {formatDate(fromDate, lang)} → {formatDate(toDate, lang)}
            </p>
          </div>
          <span className="rounded-lg bg-slate-800 px-3 py-1 font-mono text-xs font-bold text-blue-300">
            {t("attendance.summaryLine", {
              days: workedDays,
              hours: formatDuration(totalMinutes, t("common.hours"), t("common.minutes")),
              breaks: totalBreaks
            })}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr>
                <th>{t("attendance.date")}</th>
                <th>{t("attendance.employee")}</th>
                <th>{t("attendance.inTime")}</th>
                <th>{t("attendance.outTime")}</th>
                <th>{t("attendance.breakMinutes")}</th>
                <th>{t("attendance.netHours")}</th>
                <th>{t("employees.status")}</th>
                <th className="text-center no-print">{t("employees.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-6 py-14 text-center text-slate-400">
                    <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" aria-hidden />
                    {t("common.loading")}
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center text-slate-500">
                    {t("attendance.noRecords")}
                  </td>
                </tr>
              ) : (
                (printRecords ?? records).map(record => (
                  <tr key={record.id}>
                    <td className="whitespace-nowrap text-[#ded4c6]">{formatDate(record.recordDate, lang)}</td>
                    <td className="whitespace-nowrap font-semibold text-[#f0e9df]">{record.employeeName}</td>
                    <td className="whitespace-nowrap font-mono text-[#78dcbc]">
                      <span>{formatTime(record.punchInAt, lang)}</span>
                      {record.punchInPhoto && (
                        <button
                          type="button"
                          onClick={() => setViewingPhotos(record)}
                          title={t("attendance.viewPhotos")}
                          aria-label={t("attendance.viewPhotos")}
                          className="no-print ms-1.5 inline-flex items-center rounded border border-[rgba(70,195,159,0.3)] bg-[rgba(70,195,159,0.1)] p-1 text-[#78dcbc] transition-colors hover:bg-[rgba(70,195,159,0.22)]"
                        >
                          <Camera className="h-3 w-3" aria-hidden />
                        </button>
                      )}
                    </td>
                    <td className="whitespace-nowrap font-mono text-[#e6c98a]">
                      <span>{formatTime(record.punchOutAt, lang)}</span>
                      {record.punchOutPhoto && (
                        <button
                          type="button"
                          onClick={() => setViewingPhotos(record)}
                          title={t("attendance.viewPhotos")}
                          aria-label={t("attendance.viewPhotos")}
                          className="no-print ms-1.5 inline-flex items-center rounded border border-[rgba(214,171,91,0.3)] bg-[rgba(214,171,91,0.1)] p-1 text-[#e6c98a] transition-colors hover:bg-[rgba(214,171,91,0.22)]"
                        >
                          <Camera className="h-3 w-3" aria-hidden />
                        </button>
                      )}
                    </td>
                    <td className="whitespace-nowrap font-mono text-[#e6b276]">{displayedBreakMinutes(record, now)}</td>
                    <td className="whitespace-nowrap font-mono font-semibold text-[#c2a3d8]">
                      {formatDuration(displayedNetMinutes(record, now), t("common.hours"), t("common.minutes"))}
                    </td>
                    <td>
                      <span className="chip">
                        {record.status === "completed"
                          ? t("kiosk.status.completed")
                          : record.status === "on_break"
                            ? t("kiosk.status.onBreak")
                            : record.status === "absent"
                              ? t("kiosk.status.absent")
                              : t("kiosk.status.working")}
                      </span>
                      {(record.lateMinutes > 0 || record.earlyLeaveMinutes > 0) && (
                        <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[0.65rem] text-[#e6b276]">
                          {record.lateMinutes > 0 && (
                            <span className="whitespace-nowrap">
                              {t("attendance.lateShort", { minutes: record.lateMinutes })}
                            </span>
                          )}
                          {record.earlyLeaveMinutes > 0 && (
                            <span className="whitespace-nowrap text-[#c98a7e]">
                              {t("attendance.earlyLeaveShort", { minutes: record.earlyLeaveMinutes })}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="no-print">
                      <div className="flex items-center justify-center gap-1.5">
                        {(record.punchInPhoto || record.punchOutPhoto) && (
                          <button
                            type="button"
                            onClick={() => setViewingPhotos(record)}
                            title={t("attendance.viewPhotos")}
                            aria-label={t("attendance.viewPhotos")}
                            className="rounded-lg border border-[rgba(70,195,159,0.3)] bg-[rgba(43,166,136,0.12)] p-1.5 text-[#78dcbc] transition-colors hover:bg-[rgba(43,166,136,0.25)]"
                          >
                            <Camera className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setEditing(record)}
                          className="flex items-center gap-1.5 rounded-lg border border-[rgba(214,171,91,0.3)] bg-[rgba(214,171,91,0.1)] px-2.5 py-1.5 text-xs text-[#e6c98a] transition-colors hover:bg-[rgba(214,171,91,0.2)]"
                        >
                          <Edit3 className="h-3.5 w-3.5" aria-hidden />
                          <span>{t("attendance.correct")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleting(record)}
                          title={t("attendance.deleteRecord")}
                          className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-400 transition-colors hover:bg-rose-500/20"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {total > 0 && (
          <div className="no-print flex flex-wrap items-center justify-between gap-3 border-t border-[color:var(--line)] px-6 py-3 text-xs text-slate-400">
            <span>
              {t("common.pageOf", { page, pages })} · {t("common.recordsCount", { count: total })}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage(current => Math.max(1, current - 1))}
                disabled={page <= 1 || loading}
                className="btn btn-ghost px-2.5 py-1.5 text-xs disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden />
                <span>{t("common.prevPage")}</span>
              </button>
              <button
                type="button"
                onClick={() => setPage(current => Math.min(pages, current + 1))}
                disabled={page >= pages || loading}
                className="btn btn-ghost px-2.5 py-1.5 text-xs disabled:opacity-40"
              >
                <span>{t("common.nextPage")}</span>
                <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden />
              </button>
            </div>
          </div>
        )}
      </div>

      <AttendanceCorrectionModal
        record={editing}
        onClose={() => setEditing(null)}
        onSaved={() => void load()}
        onSessionEnded={onSessionEnded}
      />

      <ShiftPhotosModal
        record={viewingPhotos}
        lang={lang}
        onClose={() => setViewingPhotos(null)}
        onSessionEnded={onSessionEnded}
      />

      <ConfirmDialog
        isOpen={Boolean(deleting)}
        busy={deletingBusy}
        title={t("attendance.deleteRecord")}
        message={`${deleting?.employeeName ?? ""} — ${deleting?.recordDate ? formatDate(deleting.recordDate, lang) : ""}. ${t("attendance.confirmDeleteRecord")}`}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleting(null)}
      />
    </div>
  )
}
