import React, { useCallback, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { AlertCircle, Delete, KeyRound, Loader2, X } from "lucide-react"

import { useFocusTrap } from "../hooks/useFocusTrap"

interface PinEntryModalProps {
  isOpen: boolean
  employeeName: string
  employeeCode: string
  actionLabel: string
  busy: boolean
  errorMessage: string | null
  onClearError: () => void
  onConfirm: (pin: string) => void
  onCancel: () => void
}

function normalizeAsciiDigit(key: string): string | null {
  if (/^[0-9]$/.test(key)) return key
  const code = key.charCodeAt(0)
  if (code >= 0x0660 && code <= 0x0669) return String(code - 0x0660)
  if (code >= 0x06f0 && code <= 0x06f9) return String(code - 0x06f0)
  return null
}

const KEYPAD_ROWS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"]
]

export const PinEntryModal: React.FC<PinEntryModalProps> = ({
  isOpen,
  employeeName,
  employeeCode,
  actionLabel,
  busy,
  errorMessage,
  onClearError,
  onConfirm,
  onCancel
}) => {
  const { t } = useTranslation()
  const [pin, setPin] = useState("")
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen)

  useEffect(() => {
    if (isOpen) setPin("")
  }, [isOpen])

  useEffect(() => {
    if (errorMessage) setPin("")
  }, [errorMessage])

  const appendDigit = useCallback(
    (digit: string) => {
      if (busy || pin.length >= 4) return
      if (errorMessage) onClearError()
      const next = `${pin}${digit}`
      setPin(next)
      if (next.length === 4) {
        window.setTimeout(() => onConfirm(next), 40)
      }
    },
    [busy, pin, errorMessage, onClearError, onConfirm]
  )

  const removeDigit = useCallback(() => {
    if (busy) return
    if (errorMessage) onClearError()
    setPin(current => current.slice(0, -1))
  }, [busy, errorMessage, onClearError])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!busy) onCancel()
        return
      }
      if (event.key === "Backspace") {
        event.preventDefault()
        removeDigit()
        return
      }
      if (event.key === "Enter" && pin.length === 4 && !busy) {
        event.preventDefault()
        onConfirm(pin)
        return
      }
      const digit = normalizeAsciiDigit(event.key)
      if (digit) {
        event.preventDefault()
        appendDigit(digit)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isOpen, busy, pin, appendDigit, removeDigit, onConfirm, onCancel])

  if (!isOpen) return null

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(6,5,4,0.78)] p-4 backdrop-blur-sm"
      onClick={event => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pin-entry-title"
        tabIndex={-1}
        className="panel w-full max-w-sm overflow-hidden p-6"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[color:var(--line)] pb-4">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-xl border border-[rgba(214,171,91,0.35)] bg-[rgba(214,171,91,0.12)] text-[#e6c98a]">
              <KeyRound className="h-5 w-5" aria-hidden />
            </span>
            <div>
              <h3 id="pin-entry-title" className="text-base font-semibold text-[#f4ece0]">
                {t("kiosk.pinTitle")}
              </h3>
              <p className="text-xs text-[#8d8275]">
                {employeeName} ({employeeCode}) · {actionLabel}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg p-1 text-[#7b7063] transition-colors hover:bg-[rgba(255,246,230,0.06)] hover:text-[#f4ece0] disabled:opacity-50"
            aria-label={t("common.close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-4 text-center text-xs text-[#c0b4a3]">{t("kiosk.pinPrompt")}</p>

        <div dir="ltr" className="my-5 flex items-center justify-center gap-3">
          {[0, 1, 2, 3].map(slot => {
            const filled = slot < pin.length
            return (
              <div
                key={slot}
                className={`grid h-12 w-12 place-items-center rounded-xl border font-mono text-lg font-bold transition-all ${
                  filled
                    ? "border-[rgba(214,171,91,0.65)] bg-[rgba(214,171,91,0.16)] text-[#f8efd8]"
                    : "border-[color:var(--line)] bg-[rgba(11,10,8,0.65)] text-[#5c5349]"
                }`}
              >
                {filled ? "●" : "○"}
              </div>
            )
          })}
        </div>

        {errorMessage && (
          <div className="mb-4 flex items-center justify-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden />
            <span>{errorMessage}</span>
          </div>
        )}

        <div dir="ltr" className="grid grid-cols-3 gap-2.5">
          {KEYPAD_ROWS.flat().map(digit => (
            <button
              key={digit}
              type="button"
              disabled={busy}
              onClick={() => appendDigit(digit)}
              className="flex h-12 items-center justify-center rounded-xl border border-[color:var(--line)] bg-[rgba(255,246,230,0.04)] font-mono text-lg font-semibold text-[#f4ece0] transition-colors hover:border-[rgba(214,171,91,0.45)] hover:bg-[rgba(214,171,91,0.12)] active:scale-95 disabled:opacity-50"
            >
              {digit}
            </button>
          ))}
          <button
            type="button"
            disabled={busy || pin.length === 0}
            onClick={() => {
              if (errorMessage) onClearError()
              setPin("")
            }}
            className="flex h-12 items-center justify-center rounded-xl border border-[color:var(--line)] bg-[rgba(255,246,230,0.02)] text-xs font-semibold text-[#9d9182] transition-colors hover:bg-[rgba(255,246,230,0.06)] hover:text-[#f4ece0] disabled:opacity-40"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => appendDigit("0")}
            className="flex h-12 items-center justify-center rounded-xl border border-[color:var(--line)] bg-[rgba(255,246,230,0.04)] font-mono text-lg font-semibold text-[#f4ece0] transition-colors hover:border-[rgba(214,171,91,0.45)] hover:bg-[rgba(214,171,91,0.12)] active:scale-95 disabled:opacity-50"
          >
            0
          </button>
          <button
            type="button"
            disabled={busy || pin.length === 0}
            onClick={removeDigit}
            aria-label={t("common.back")}
            className="flex h-12 items-center justify-center rounded-xl border border-[color:var(--line)] bg-[rgba(255,246,230,0.02)] text-[#c0b4a3] transition-colors hover:bg-[rgba(255,246,230,0.06)] hover:text-[#f4ece0] disabled:opacity-40"
          >
            <Delete className="h-5 w-5" aria-hidden />
          </button>
        </div>

        <div className="mt-5 flex gap-2.5 border-t border-[color:var(--line)] pt-4">
          <button type="button" onClick={onCancel} disabled={busy} className="btn btn-ghost flex-1">
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={busy || pin.length !== 4}
            onClick={() => onConfirm(pin)}
            className="btn btn-primary flex-1"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            <span>{busy ? t("common.loading") : t("common.confirm")}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
