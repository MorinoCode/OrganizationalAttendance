import React, { useState } from "react"

import { formatDate, formatDateTime, fromDateTimeLocalValue, minutesToTime, timeToMinutes } from "../services/date"
import { Language } from "../types"

interface TemporalInputProps {
  id?: string
  value: string
  onChange: (value: string) => void
  lang: Language
  className?: string
  min?: string
  max?: string
  step?: number | string
  required?: boolean
  disabled?: boolean
}

function displayValue(type: "date" | "time" | "datetime-local", value: string, lang: Language): string {
  if (!value) return ""
  if (type === "date") return formatDate(value, lang)
  if (type === "time") {
    const minutes = timeToMinutes(value)
    return minutes === null ? "" : minutesToTime(minutes)
  }
  const timestamp = fromDateTimeLocalValue(value)
  return timestamp === null ? "" : formatDateTime(timestamp, lang)
}

function TemporalInput({
  type,
  id,
  value,
  onChange,
  lang,
  className = "",
  min,
  max,
  step,
  required,
  disabled
}: TemporalInputProps & { type: "date" | "time" | "datetime-local" }) {
  const [focused, setFocused] = useState(false)
  const formatted = displayValue(type, value, lang)
  const showOverlay = Boolean(value) && Boolean(formatted) && !focused

  return (
    <div className="relative">
      <input
        id={id}
        type={type}
        lang={lang}
        dir="ltr"
        value={value}
        min={min}
        max={max}
        step={step}
        required={required}
        disabled={disabled}
        onChange={event => onChange(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className={`${className} localized-temporal${showOverlay ? " localized-temporal-value" : ""}`}
      />
      {showOverlay && (
        <span
          aria-hidden="true"
          dir="ltr"
          className="pointer-events-none absolute inset-y-0 start-3 end-9 flex items-center overflow-hidden text-ellipsis whitespace-nowrap text-sm text-[#f4ece0]"
        >
          {formatted}
        </span>
      )}
    </div>
  )
}

export const LocalizedDateInput: React.FC<TemporalInputProps> = props => (
  <TemporalInput {...props} type="date" />
)

export const LocalizedTimeInput: React.FC<TemporalInputProps> = props => (
  <TemporalInput {...props} type="time" />
)

export const LocalizedDateTimeInput: React.FC<TemporalInputProps> = props => (
  <TemporalInput {...props} type="datetime-local" />
)