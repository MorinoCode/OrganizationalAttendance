import React, { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { Camera, CameraOff, CheckCircle2, Clock, Loader2, X } from "lucide-react"

import { api } from "../services/api"
import { errorKey, isApiError } from "../services/errors"
import { formatDate, formatDuration, formatTime } from "../services/date"
import { displayedNetMinutes } from "../services/liveAttendance"
import { AttendanceRecord, Language } from "../types"
import { useFocusTrap } from "../hooks/useFocusTrap"

interface ShiftPhotosModalProps {
  record: AttendanceRecord | null
  lang: Language
  onClose: () => void
  onSessionEnded?: (message: string) => void
}

export const ShiftPhotosModal: React.FC<ShiftPhotosModalProps> = ({
  record,
  lang,
  onClose,
  onSessionEnded
}) => {
  const { t } = useTranslation()
  const [inSrc, setInSrc] = useState<string | null>(null)
  const [outSrc, setOutSrc] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const dialogRef = useFocusTrap<HTMLDivElement>(Boolean(record))

  useEffect(() => {
    if (!record) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [record, onClose])

  useEffect(() => {
    if (!record) {
      setInSrc(null)
      setOutSrc(null)
      return
    }

    let active = true
    setLoading(true)
    setInSrc(null)
    setOutSrc(null)

    const loadPhotos = async () => {
      try {
        const [inData, outData] = await Promise.all([
          record.punchInPhoto ? api.attendance.photo(record.punchInPhoto) : Promise.resolve(null),
          record.punchOutPhoto ? api.attendance.photo(record.punchOutPhoto) : Promise.resolve(null)
        ])
        if (active) {
          setInSrc(inData)
          setOutSrc(outData)
        }
      } catch (caught) {
        if (!active) return
        if (isApiError(caught) && caught.code === "unauthorized" && onSessionEnded) {
          onSessionEnded(t(errorKey(caught)))
          return
        }
      } finally {
        if (active) setLoading(false)
      }
    }

    void loadPhotos()
    return () => {
      active = false
    }
  }, [record, onSessionEnded, t])

  if (!record) return null

  const renderSlot = ({
    title,
    timeValue,
    photoPath,
    photoSrc,
    accentClass,
    icon,
    badge
  }: {
    title: string
    timeValue: number | null
    photoPath: string | null
    photoSrc: string | null
    accentClass: string
    icon: React.ReactNode
    badge?: string | null
  }) => (
    <div className="flex flex-col overflow-hidden rounded-xl border border-[color:var(--line)] bg-[rgba(11,10,8,0.6)]">
      <div className="flex items-center justify-between border-b border-[color:var(--line)] px-4 py-3">
        <div className="flex items-center gap-2">
          <span className={accentClass}>{icon}</span>
          <span className="text-xs font-semibold text-[#f4ece0]">{title}</span>
        </div>
        <div className="flex items-center gap-2">
          {badge && (
            <span className="rounded-md border border-[rgba(214,171,91,0.3)] bg-[rgba(214,171,91,0.1)] px-2 py-0.5 text-[0.65rem] text-[#e6c98a]">
              {badge}
            </span>
          )}
          <span className="font-mono text-xs font-semibold text-[#d6ab5b]">
            {formatTime(timeValue, lang)}
          </span>
        </div>
      </div>

      <div className="relative grid aspect-[4/3] w-full place-items-center bg-[#090807]">
        {loading && photoPath ? (
          <Loader2 className="h-6 w-6 animate-spin text-[#d6ab5b]" aria-hidden />
        ) : photoSrc ? (
          <img
            src={photoSrc}
            alt={`${record.employeeName} — ${title}`}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex flex-col items-center gap-2 px-6 text-center text-xs text-[#7b7063]">
            <CameraOff className="h-8 w-8 opacity-60" aria-hidden />
            <span>
              {photoPath ? t("attendance.photoExpiredOrMissing") : t("attendance.noPhotoCaptured")}
            </span>
          </div>
        )}
      </div>
    </div>
  )

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(6,5,4,0.78)] p-4 backdrop-blur-sm"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shift-photos-title"
        tabIndex={-1}
        className="custom-scrollbar panel max-h-[92vh] w-full max-w-3xl overflow-y-auto p-6"
      >
        <div className="flex items-start justify-between gap-4 border-b border-[color:var(--line)] pb-4">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-xl border border-[rgba(214,171,91,0.35)] bg-[rgba(214,171,91,0.12)] text-[#e6c98a]">
              <Camera className="h-5 w-5" aria-hidden />
            </span>
            <div>
              <h3 id="shift-photos-title" className="text-base font-semibold text-[#f4ece0]">
                {t("attendance.shiftPhotosTitle")}
              </h3>
              <p className="mt-0.5 text-xs text-[#8d8275]">
                {record.employeeName} · {formatDate(record.recordDate, lang)} ·{" "}
                {formatDuration(displayedNetMinutes(record, Date.now()), t("common.hours"), t("common.minutes"))}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#7b7063] transition-colors hover:bg-[rgba(255,246,230,0.06)] hover:text-[#f4ece0]"
            aria-label={t("common.close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
          {renderSlot({
            title: t("attendance.inTime"),
            timeValue: record.punchInAt,
            photoPath: record.punchInPhoto,
            photoSrc: inSrc,
            accentClass: "text-[#78dcbc]",
            icon: <Clock className="h-4 w-4" aria-hidden />,
            badge: record.lateMinutes > 0 ? t("attendance.lateShort", { minutes: record.lateMinutes }) : null
          })}
          {renderSlot({
            title: t("attendance.outTime"),
            timeValue: record.punchOutAt,
            photoPath: record.punchOutPhoto,
            photoSrc: outSrc,
            accentClass: "text-[#e6c98a]",
            icon: <CheckCircle2 className="h-4 w-4" aria-hidden />,
            badge: record.earlyLeaveMinutes > 0 ? t("attendance.earlyLeaveShort", { minutes: record.earlyLeaveMinutes }) : null
          })}
        </div>

        <p className="mt-4 text-center text-[0.7rem] text-[#7b7063]">
          {t("attendance.photoRetentionNote")}
        </p>
      </div>
    </div>,
    document.body
  )
}
