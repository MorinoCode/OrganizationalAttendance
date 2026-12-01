"use strict"


const crypto = require("node:crypto")
const path = require("node:path")
const { getDb, getDatabasePath, withTransaction } = require("./index.cjs")
const { appError } = require("../lib/errors.cjs")
const auth = require("../lib/auth.cjs")
const punchPhotos = require("../punchPhotos.cjs")
const time = require("../lib/time.cjs")
const shift = require("../lib/shift.cjs")
const {
  requireString,
  optionalString,
  toInteger,
  toNumber,
  toMinor,
  toBoolean,
  assertDateKey
} = require("../lib/validate.cjs")

const SALARY_TYPES = ["fixed_monthly", "hourly", "daily", "custom"]
const PAYMENT_METHODS = ["cash", "bank_transfer", "cheque", "knet"]
const ATTENDANCE_STATUSES = ["present", "on_break", "completed", "absent"]

const newId = prefix => `${prefix}-${crypto.randomUUID()}`
const nowIso = () => new Date().toISOString()

function defaultPhotoRoot() {
  const dbPath = getDatabasePath()
  if (!dbPath || dbPath === ":memory:") return null
  return path.dirname(dbPath)
}

function normalizeDigits(value) {
  return String(value ?? "")
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06f0))
    .trim()
}

function parseEmployeePin(rawPin) {
  const normalized = normalizeDigits(rawPin)
  if (!/^\d{4}$/.test(normalized)) {
    throw appError("invalid_employee_pin", "Employee PIN must be exactly 4 digits.")
  }
  return normalized
}

function verifyEmployeePin(employee, pin) {
  if (!employee?.pin_hash) return
  const normalized = normalizeDigits(pin)
  if (!normalized) {
    throw appError("employee_pin_required", "Employee PIN is required.")
  }
  if (!/^\d{4}$/.test(normalized) || !auth.verifyPassword(normalized, employee.pin_hash)) {
    throw appError("invalid_employee_pin", "Incorrect employee PIN.")
  }
}


function mapSettings(row) {
  return {
    companyName: row.company_name ?? "",
    ownerName: row.owner_name ?? "",
    ownerRole: row.owner_role ?? "",
    currency: row.currency ?? "KWD",
    currencyDecimals: Number(row.currency_decimals ?? 3),
    defaultDailyHours: Number(row.default_daily_hours ?? 8),
    standardWorkDays: Number(row.standard_work_days ?? 26),
    overtimeMultiplier: Number(row.overtime_multiplier ?? 1.25),
    shiftStartMinutes: Number(row.shift_start_minutes ?? 480),
    shiftEndMinutes: Number(row.shift_end_minutes ?? 1020),
    graceMinutes: Number(row.grace_minutes ?? 10),
    workDays: shift.parseWorkDays(row.work_days) ?? [0, 1, 2, 3, 4],
    isConfigured: Boolean(row.is_configured),
    logoPath: row.logo_path ?? null,
    hasPassword: Boolean(row.admin_password_hash),
    updatedAt: row.updated_at ?? null
  }
}

function mapEmployee(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    employeeCode: row.employee_code,
    phone: row.phone ?? "",
    department: row.department ?? "",
    salaryType: row.salary_type,
    baseRateMinor: Number(row.base_rate_minor ?? 0),
    isActive: Boolean(row.is_active),
    hasHistory: Boolean(row.has_history),
    hasPin: Boolean(row.pin_hash),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function mapBreak(row) {
  return {
    id: row.id,
    breakStartAt: Number(row.break_start_at),
    breakEndAt: row.break_end_at === null ? null : Number(row.break_end_at),
    durationMinutes: Number(row.duration_minutes ?? 0)
  }
}

function mapAttendance(row, breaks = [], now = Date.now()) {
  const punchInAt = row.punch_in_at === null ? null : Number(row.punch_in_at)
  const punchOutAt = row.punch_out_at === null ? null : Number(row.punch_out_at)
  // `break_minutes` is the source of truth for stored breaks. A running break is
  // exposed through `breaks` and is added once by the display layer, never here.
  const breakMinutes = Number(row.break_minutes ?? 0)
  const netMinutes = punchOutAt === null
    ? Math.max(0, time.minutesBetween(punchInAt, now) - breakMinutes)
    : Number(row.net_minutes ?? 0)

  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name ?? "",
    recordDate: row.record_date,
    punchInAt,
    punchOutAt,
    breakMinutes,
    netMinutes,
    lateMinutes: Number(row.late_minutes ?? 0),
    earlyLeaveMinutes: Number(row.early_leave_minutes ?? 0),
    punchInPhoto: row.punch_in_photo ?? null,
    punchOutPhoto: row.punch_out_photo ?? null,
    status: row.status,
    notes: row.notes ?? "",
    breaks
  }
}

function mapPayslip(row) {
  const nullable = key => (row[key] === null || row[key] === "" ? "" : row[key])
  return {
    id: row.id,
    number: row.number,
    employeeId: row.employee_id,
    employeeName: row.employee_name,
    employeeCode: row.employee_code,
    department: row.department ?? "",
    salaryType: row.salary_type,
    baseRateMinor: Number(row.base_rate_minor ?? 0),
    periodStart: row.period_start,
    periodEnd: row.period_end,
    workedDays: Number(row.worked_days ?? 0),
    workedMinutes: Number(row.worked_minutes ?? 0),
    breakMinutes: Number(row.break_minutes ?? 0),
    overtimeMinutes: Number(row.overtime_minutes ?? 0),
    baseSalaryMinor: Number(row.base_salary_minor ?? 0),
    overtimeAmountMinor: Number(row.overtime_amount_minor ?? 0),
    bonusesMinor: Number(row.bonuses_minor ?? 0),
    deductionsMinor: Number(row.deductions_minor ?? 0),
    netAmountMinor: Number(row.net_amount_minor ?? 0),
    paymentDate: nullable("payment_date"),
    paymentMethod: row.payment_method ?? "bank_transfer",
    notes: row.notes ?? "",
    isSigned: Boolean(row.is_signed),
    signedAt: row.signed_at ?? null,
    createdAt: row.created_at
  }
}


function logAudit(db, { actor, entity, entityId, action, details }) {
  db.prepare(
    "INSERT INTO audit_logs (at, actor, entity, entity_id, action, details) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(
    nowIso(),
    actor || "system",
    entity,
    entityId ?? null,
    action,
    typeof details === "string" ? details : JSON.stringify(details ?? {})
  )
}

function listAuditLogs(limit = 50) {
  return getDb()
    .prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?")
    .all(toInteger(limit, { min: 1, max: 500, fallback: 50 }))
    .map(row => ({
      id: Number(row.id),
      at: row.at,
      actor: row.actor,
      entity: row.entity,
      entityId: row.entity_id,
      action: row.action,
      details: row.details
    }))
}


function rawSettingsRow(db = getDb()) {
  const row = db.prepare("SELECT * FROM company_settings WHERE id = 1").get()
  if (!row) throw appError("settings_missing", "Company settings are missing.")
  return row
}

function getSettings() {
  return mapSettings(rawSettingsRow())
}

function getPasswordHash() {
  return rawSettingsRow().admin_password_hash || ""
}

function setPasswordHash(hash, actor) {
  return withTransaction(db => {
    db.prepare("UPDATE company_settings SET admin_password_hash = ?, is_configured = 1, updated_at = ? WHERE id = 1")
      .run(requireString(hash, "password_hash_required", 400), nowIso())
    logAudit(db, { actor, entity: "settings", entityId: "1", action: "password_changed" })
    return mapSettings(rawSettingsRow(db))
  })
}

function scheduledMinuteOfDay(value, label) {
  const minutes = shift.timeToMinutes(value)
  if (minutes === null) throw appError("invalid_shift_range", `${label} is not a valid time of day.`)
  return minutes
}

function shiftSettings(db = getDb()) {
  return mapSettings(rawSettingsRow(db))
}

function resolveShiftSettings(patch = {}, current) {
  const shiftStartMinutes = patch.shiftStartMinutes !== undefined
    ? scheduledMinuteOfDay(patch.shiftStartMinutes, "Shift start")
    : scheduledMinuteOfDay(current.shift_start_minutes, "Shift start")
  const shiftEndMinutes = patch.shiftEndMinutes !== undefined
    ? scheduledMinuteOfDay(patch.shiftEndMinutes, "Shift end")
    : scheduledMinuteOfDay(current.shift_end_minutes, "Shift end")

  if (shiftEndMinutes <= shiftStartMinutes) {
    throw appError("invalid_shift_range", "Shift end must be after the shift start.")
  }

  const graceMinutes = patch.graceMinutes !== undefined
    ? toInteger(patch.graceMinutes, { min: 0, max: 120, fallback: Number(current.grace_minutes ?? 10) })
    : Number(current.grace_minutes ?? 10)

  const workDays = shift.parseWorkDays(patch.workDays !== undefined ? patch.workDays : current.work_days)
  if (!workDays) throw appError("invalid_work_days", "At least one working day is required.")

  return {
    shift_start_minutes: shiftStartMinutes,
    shift_end_minutes: shiftEndMinutes,
    grace_minutes: graceMinutes,
    work_days: workDays.join(",")
  }
}

function updateSettings(patch = {}, actor) {
  return withTransaction(db => {
    const current = rawSettingsRow(db)

    const currency = patch.currency !== undefined
      ? requireString(patch.currency, "currency_required", 12)
      : current.currency

    const shiftPatch = resolveShiftSettings(patch, current)

    const next = {
      company_name: patch.companyName !== undefined
        ? requireString(patch.companyName, "company_name_required", 120)
        : current.company_name,
      owner_name: patch.ownerName !== undefined
        ? requireString(patch.ownerName, "owner_name_required", 120)
        : current.owner_name,
      owner_role: patch.ownerRole !== undefined
        ? optionalString(patch.ownerRole, 120)
        : current.owner_role,
      currency,
      currency_decimals: patch.currencyDecimals !== undefined
        ? toInteger(patch.currencyDecimals, { min: 0, max: 4, fallback: current.currency_decimals })
        : current.currency_decimals,
      default_daily_hours: patch.defaultDailyHours !== undefined
        ? toNumber(patch.defaultDailyHours, { min: 1, max: 24, fallback: current.default_daily_hours })
        : current.default_daily_hours,
      standard_work_days: patch.standardWorkDays !== undefined
        ? toInteger(patch.standardWorkDays, { min: 1, max: 31, fallback: current.standard_work_days })
        : current.standard_work_days,
      overtime_multiplier: patch.overtimeMultiplier !== undefined
        ? toNumber(patch.overtimeMultiplier, { min: 0, max: 10, fallback: current.overtime_multiplier })
        : current.overtime_multiplier,
      shift_start_minutes: shiftPatch.shift_start_minutes,
      shift_end_minutes: shiftPatch.shift_end_minutes,
      grace_minutes: shiftPatch.grace_minutes,
      work_days: shiftPatch.work_days,
      is_configured: patch.isConfigured !== undefined
        ? (toBoolean(patch.isConfigured) ? 1 : 0)
        : current.is_configured,
      logo_path: patch.logoPath !== undefined ? optionalString(patch.logoPath, 400) : current.logo_path
    }

    db.prepare(`
      UPDATE company_settings SET
        company_name = ?, owner_name = ?, owner_role = ?, currency = ?, currency_decimals = ?,
        default_daily_hours = ?, standard_work_days = ?, overtime_multiplier = ?,
        shift_start_minutes = ?, shift_end_minutes = ?, grace_minutes = ?, work_days = ?,
        is_configured = ?, logo_path = ?, updated_at = ?
      WHERE id = 1
    `).run(
      next.company_name,
      next.owner_name,
      next.owner_role,
      next.currency,
      next.currency_decimals,
      next.default_daily_hours,
      next.standard_work_days,
      next.overtime_multiplier,
      next.shift_start_minutes,
      next.shift_end_minutes,
      next.grace_minutes,
      next.work_days,
      next.is_configured,
      next.logo_path,
      nowIso()
    )

    logAudit(db, { actor, entity: "settings", entityId: "1", action: "updated" })
    return mapSettings(rawSettingsRow(db))
  })
}


const EMPLOYEE_HISTORY_SQL = `
  EXISTS (SELECT 1 FROM attendance_records a WHERE a.employee_id = e.id)
  OR EXISTS (SELECT 1 FROM payslips p WHERE p.employee_id = e.id)
`

function employeeRow(db, id) {
  return db
    .prepare(`SELECT e.*, (${EMPLOYEE_HISTORY_SQL}) AS has_history FROM employees e WHERE e.id = ?`)
    .get(String(id ?? ""))
}

function getEmployee(id) {
  const row = employeeRow(getDb(), id)
  return row ? mapEmployee(row) : null
}

function listEmployees({ includeInactive = false } = {}) {
  const sql = includeInactive
    ? `SELECT e.*, (${EMPLOYEE_HISTORY_SQL}) AS has_history FROM employees e ORDER BY e.is_active DESC, e.full_name COLLATE NOCASE`
    : `SELECT e.*, (${EMPLOYEE_HISTORY_SQL}) AS has_history FROM employees e WHERE e.is_active = 1 ORDER BY e.full_name COLLATE NOCASE`
  return getDb().prepare(sql).all().map(mapEmployee)
}

function listPublicEmployees() {
  return getDb()
    .prepare("SELECT id, full_name, employee_code, department, pin_hash FROM employees WHERE is_active = 1 ORDER BY full_name COLLATE NOCASE")
    .all()
    .map(row => ({
      id: row.id,
      fullName: row.full_name,
      employeeCode: row.employee_code,
      department: row.department ?? "",
      hasPin: Boolean(row.pin_hash)
    }))
}

function assertUniqueCode(db, employeeCode, excludeId) {
  const row = db
    .prepare("SELECT id FROM employees WHERE employee_code = ? AND id IS NOT ?")
    .get(employeeCode, excludeId ?? null)
  if (row) throw appError("employee_code_taken", "This employee code is already used.")
}

function saveEmployee(input = {}, actor) {
  return withTransaction(db => {
    const fullName = requireString(input.fullName, "employee_name_required", 120)
    const employeeCode = requireString(input.employeeCode, "employee_code_required", 40)
    const salaryType = SALARY_TYPES.includes(input.salaryType) ? input.salaryType : "custom"
    const baseRateMinor = toMinor(input.baseRateMinor)
    const phone = optionalString(input.phone, 40)
    const department = optionalString(input.department, 80)
    const hasPinInput = input.pin !== undefined && normalizeDigits(input.pin) !== ""
    const clearPin = toBoolean(input.clearPin)

    if (input.id) {
      const existing = employeeRow(db, input.id)
      if (!existing) throw appError("employee_not_found", "Employee not found.")
      assertUniqueCode(db, employeeCode, existing.id)

      const pinHash = clearPin
        ? ""
        : hasPinInput
          ? auth.hashPassword(parseEmployeePin(input.pin))
          : (existing.pin_hash ?? "")

      db.prepare(`
        UPDATE employees SET full_name = ?, employee_code = ?, phone = ?, department = ?,
          salary_type = ?, base_rate_minor = ?, pin_hash = ?, updated_at = ?
        WHERE id = ?
      `).run(fullName, employeeCode, phone, department, salaryType, baseRateMinor, pinHash, nowIso(), existing.id)

      logAudit(db, {
        actor,
        entity: "employee",
        entityId: existing.id,
        action: "updated",
        details: {
          before: { fullName: existing.full_name, code: existing.employee_code, baseRateMinor: existing.base_rate_minor },
          after: { fullName, employeeCode, baseRateMinor, pinUpdated: hasPinInput || clearPin }
        }
      })
      return mapEmployee(employeeRow(db, existing.id))
    }

    assertUniqueCode(db, employeeCode, null)
    const pinHash = hasPinInput ? auth.hashPassword(parseEmployeePin(input.pin)) : ""
    const id = newId("emp")
    db.prepare(`
      INSERT INTO employees (id, full_name, employee_code, phone, department, salary_type, base_rate_minor, is_active, pin_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(id, fullName, employeeCode, phone, department, salaryType, baseRateMinor, pinHash, nowIso(), nowIso())

    logAudit(db, { actor, entity: "employee", entityId: id, action: "created" })
    return mapEmployee(employeeRow(db, id))
  })
}

function setEmployeeActive(id, isActive, actor) {
  return withTransaction(db => {
    const existing = employeeRow(db, id)
    if (!existing) throw appError("employee_not_found", "Employee not found.")
    db.prepare("UPDATE employees SET is_active = ?, updated_at = ? WHERE id = ?")
      .run(toBoolean(isActive) ? 1 : 0, nowIso(), existing.id)
    logAudit(db, {
      actor,
      entity: "employee",
      entityId: existing.id,
      action: toBoolean(isActive) ? "activated" : "deactivated"
    })
    return mapEmployee(employeeRow(db, existing.id))
  })
}

function deleteEmployee(id, actor) {
  return withTransaction(db => {
    const existing = employeeRow(db, id)
    if (!existing) throw appError("employee_not_found", "Employee not found.")

    const payslips = db.prepare("SELECT COUNT(*) AS total FROM payslips WHERE employee_id = ?").get(existing.id).total
    const attendance = db.prepare("SELECT COUNT(*) AS total FROM attendance_records WHERE employee_id = ?").get(existing.id).total
    if (Number(payslips) > 0 || Number(attendance) > 0) {
      throw appError("employee_has_history", "Employees with payroll or attendance history cannot be deleted.")
    }

    db.prepare("DELETE FROM employees WHERE id = ?").run(existing.id)
    logAudit(db, { actor, entity: "employee", entityId: existing.id, action: "deleted", details: { fullName: existing.full_name } })
    return { id: existing.id }
  })
}


const BREAKS_CHUNK_SIZE = 500

function breaksFor(db, attendanceIds) {
  if (attendanceIds.length === 0) return new Map()
  const grouped = new Map()
  for (let start = 0; start < attendanceIds.length; start += BREAKS_CHUNK_SIZE) {
    const chunk = attendanceIds.slice(start, start + BREAKS_CHUNK_SIZE)
    const placeholders = chunk.map(() => "?").join(", ")
    const rows = db
      .prepare(`SELECT * FROM break_logs WHERE attendance_id IN (${placeholders}) ORDER BY break_start_at`)
      .all(...chunk)
    for (const row of rows) {
      const list = grouped.get(row.attendance_id) ?? []
      list.push(mapBreak(row))
      grouped.set(row.attendance_id, list)
    }
  }
  return grouped
}

function attendanceWhere({ employeeId, fromDate, toDate } = {}) {
  const clauses = []
  const params = []
  if (employeeId) {
    clauses.push("a.employee_id = ?")
    params.push(String(employeeId))
  }
  if (fromDate) {
    clauses.push("a.record_date >= ?")
    params.push(assertDateKey(fromDate, "invalid_date"))
  }
  if (toDate) {
    clauses.push("a.record_date <= ?")
    params.push(assertDateKey(toDate, "invalid_date"))
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params }
}

const ATTENDANCE_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 200

function resolvePage({ page, pageSize, limit, offset } = {}, fallbackSize = ATTENDANCE_PAGE_SIZE) {
  const size = toInteger(pageSize ?? limit, { min: 1, max: MAX_PAGE_SIZE, fallback: fallbackSize })
  const pageNumber = toInteger(page, { min: 1, max: 1_000_000, fallback: 1 })
  const skip = toInteger(offset !== undefined ? offset : (pageNumber - 1) * size, {
    min: 0,
    max: 100_000_000,
    fallback: 0
  })
  return { limit: size, offset: skip, page: Math.floor(skip / size) + 1, pageSize: size }
}

function attendanceQuery(db, filter = {}) {
  const { employeeId, fromDate, toDate, page, pageSize, limit, offset } = filter
  const { where, params } = attendanceWhere({ employeeId, fromDate, toDate })
  const paged = page !== undefined || pageSize !== undefined || limit !== undefined || offset !== undefined
  const paging = paged ? resolvePage({ page, pageSize, limit, offset }) : null

  const rows = db
    .prepare(`
      SELECT a.*, e.full_name AS employee_name
      FROM attendance_records a
      JOIN employees e ON e.id = a.employee_id
      ${where}
      ORDER BY a.record_date DESC, a.punch_in_at DESC
      ${paging ? "LIMIT ? OFFSET ?" : ""}
    `)
    .all(...params, ...(paging ? [paging.limit, paging.offset] : []))

  const breaks = breaksFor(db, rows.map(row => row.id))
  const now = Date.now()
  return rows.map(row => mapAttendance(row, breaks.get(row.id) ?? [], now))
}

function listAttendance(filter = {}) {
  return attendanceQuery(getDb(), filter)
}

function countAttendance(filter = {}) {
  const { where, params } = attendanceWhere(filter)
  const row = getDb()
    .prepare(`
      SELECT COUNT(*) AS total
      FROM attendance_records a
      JOIN employees e ON e.id = a.employee_id
      ${where}
    `)
    .get(...params)
  return Number(row?.total ?? 0)
}

function attendancePage(filter = {}, { withCount = true } = {}) {
  const paging = resolvePage(filter)
  return {
    rows: attendanceQuery(getDb(), { ...filter, ...paging }),
    total: withCount ? countAttendance(filter) : null,
    page: paging.page,
    pageSize: paging.pageSize
  }
}

function todayRecords(employeeId) {
  const today = time.localDateKey()
  return listAttendance({ employeeId, fromDate: today, toDate: today })
}

function findOpenRecord(db, employeeId) {
  const row = db
    .prepare(`
      SELECT * FROM attendance_records
      WHERE employee_id = ? AND punch_in_at IS NOT NULL AND punch_out_at IS NULL
      ORDER BY punch_in_at DESC LIMIT 1
    `)
    .get(String(employeeId))
  if (!row) throw appError("no_active_shift", "There is no open shift for this employee.")
  return row
}

function recordById(db, id) {
  return db.prepare("SELECT * FROM attendance_records WHERE id = ?").get(String(id ?? ""))
}

function attendanceResult(db, id) {
  const row = recordById(db, id)
  const breaks = breaksFor(db, [row.id]).get(row.id) ?? []
  return mapAttendance(row, breaks)
}

function punchIn(employeeId, { now = Date.now(), actor, pin, photoDataUrl, photoRoot, skipPin = false } = {}) {
  return withTransaction(db => {
    const employee = employeeRow(db, employeeId)
    if (!employee) throw appError("employee_not_found", "Employee not found.")
    if (!Number(employee.is_active)) throw appError("employee_inactive", "Employee is not active.")
    if (!skipPin) verifyEmployeePin(employee, pin)

    const recordDate = time.localDateKey(now)
    const openRecord = db
      .prepare(`
        SELECT * FROM attendance_records
        WHERE employee_id = ? AND record_date = ? AND punch_in_at IS NOT NULL AND punch_out_at IS NULL
        ORDER BY punch_in_at DESC LIMIT 1
      `)
      .get(employee.id, recordDate)

    if (openRecord) {
      return attendanceResult(db, openRecord.id)
    }

    db.prepare("DELETE FROM attendance_records WHERE employee_id = ? AND record_date = ? AND status = 'absent' AND punch_in_at IS NULL")
      .run(employee.id, recordDate)

    const id = newId("att")
    const stamp = nowIso()
    const schedule = shiftSettings(db)
    const priorShifts = db
      .prepare("SELECT COUNT(*) AS total FROM attendance_records WHERE employee_id = ? AND record_date = ? AND punch_in_at IS NOT NULL")
      .get(employee.id, recordDate)
    const isFirstShiftToday = Number(priorShifts?.total ?? 0) === 0

    const lateMinutes = (isFirstShiftToday && shift.isWorkingDay(recordDate, schedule.workDays))
      ? shift.lateMinutesFor({
        punchInAt: now,
        recordDate,
        shiftStartMinutes: schedule.shiftStartMinutes,
        graceMinutes: schedule.graceMinutes
      })
      : 0

    const resolvedRoot = photoRoot !== undefined ? photoRoot : defaultPhotoRoot()
    const punchInPhoto = photoDataUrl && resolvedRoot
      ? punchPhotos.savePunchPhoto(resolvedRoot, {
        attendanceId: id,
        kind: "in",
        recordDate,
        dataUrl: photoDataUrl
      })
      : null

    db.prepare(`
      INSERT INTO attendance_records
        (id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes, status, notes, created_at, updated_at, late_minutes, early_leave_minutes, punch_in_photo, punch_out_photo)
      VALUES (?, ?, ?, ?, NULL, 0, 0, 'present', '', ?, ?, ?, 0, ?, NULL)
    `).run(id, employee.id, recordDate, now, stamp, stamp, lateMinutes, punchInPhoto)

    logAudit(db, {
      actor: actor || "kiosk",
      entity: "attendance",
      entityId: id,
      action: "punch_in",
      details: punchInPhoto ? { hasPhoto: true } : {}
    })
    return attendanceResult(db, id)
  })
}

function startBreak(employeeId, { now = Date.now(), actor, pin, skipPin = false } = {}) {
  return withTransaction(db => {
    const employee = employeeRow(db, employeeId)
    if (employee && !skipPin) verifyEmployeePin(employee, pin)
    const record = findOpenRecord(db, employeeId)
    const openBreak = db
      .prepare("SELECT * FROM break_logs WHERE attendance_id = ? AND break_end_at IS NULL")
      .get(record.id)
    if (openBreak) throw appError("break_already_open", "A break is already running.")

    db.prepare(`
      INSERT INTO break_logs (id, attendance_id, break_start_at, break_end_at, duration_minutes)
      VALUES (?, ?, ?, NULL, 0)
    `).run(newId("brk"), record.id, now)

    db.prepare("UPDATE attendance_records SET status = 'on_break', updated_at = ? WHERE id = ?")
      .run(nowIso(), record.id)

    logAudit(db, { actor: actor || "kiosk", entity: "attendance", entityId: record.id, action: "break_start" })
    return attendanceResult(db, record.id)
  })
}

function closeOpenBreak(db, attendanceId, now) {
  const openBreak = db
    .prepare("SELECT * FROM break_logs WHERE attendance_id = ? AND break_end_at IS NULL")
    .get(attendanceId)
  if (!openBreak) return null

  const duration = time.minutesBetween(Number(openBreak.break_start_at), now)
  db.prepare("UPDATE break_logs SET break_end_at = ?, duration_minutes = ? WHERE id = ?")
    .run(now, duration, openBreak.id)
  return { id: openBreak.id, duration }
}

function sumBreakMinutes(db, attendanceId) {
  const row = db
    .prepare("SELECT COALESCE(SUM(duration_minutes), 0) AS total FROM break_logs WHERE attendance_id = ?")
    .get(attendanceId)
  return Number(row?.total ?? 0)
}

function endBreak(employeeId, { now = Date.now(), actor, pin, skipPin = false } = {}) {
  return withTransaction(db => {
    const employee = employeeRow(db, employeeId)
    if (employee && !skipPin) verifyEmployeePin(employee, pin)
    const record = findOpenRecord(db, employeeId)
    const closed = closeOpenBreak(db, record.id, now)
    if (!closed) throw appError("no_open_break", "There is no running break.")

    const breakMinutes = sumBreakMinutes(db, record.id)
    db.prepare("UPDATE attendance_records SET break_minutes = ?, status = 'present', updated_at = ? WHERE id = ?")
      .run(breakMinutes, nowIso(), record.id)

    logAudit(db, { actor: actor || "kiosk", entity: "attendance", entityId: record.id, action: "break_end" })
    return attendanceResult(db, record.id)
  })
}

function punchOut(employeeId, { now = Date.now(), actor, pin, photoDataUrl, photoRoot, skipPin = false } = {}) {
  return withTransaction(db => {
    const employee = employeeRow(db, employeeId)
    if (employee && !skipPin) verifyEmployeePin(employee, pin)
    const record = findOpenRecord(db, employeeId)
    if (now < Number(record.punch_in_at)) throw appError("invalid_time_range", "Punch-out time is before punch-in.")

    closeOpenBreak(db, record.id, now)

    const breakMinutes = sumBreakMinutes(db, record.id)
    const grossMinutes = time.minutesBetween(Number(record.punch_in_at), now)
    const netMinutes = Math.max(0, grossMinutes - breakMinutes)

    const schedule = shiftSettings(db)
    const workingDay = shift.isWorkingDay(record.record_date, schedule.workDays)
    const lateMinutes = workingDay
      ? shift.lateMinutesFor({
        punchInAt: Number(record.punch_in_at),
        recordDate: record.record_date,
        shiftStartMinutes: schedule.shiftStartMinutes,
        graceMinutes: schedule.graceMinutes
      })
      : 0
    const earlyLeaveMinutes = workingDay
      ? shift.earlyLeaveMinutesFor({
        punchOutAt: now,
        recordDate: record.record_date,
        shiftEndMinutes: schedule.shiftEndMinutes,
        graceMinutes: schedule.graceMinutes
      })
      : 0

    const resolvedRoot = photoRoot !== undefined ? photoRoot : defaultPhotoRoot()
    const punchOutPhoto = photoDataUrl && resolvedRoot
      ? punchPhotos.savePunchPhoto(resolvedRoot, {
        attendanceId: record.id,
        kind: "out",
        recordDate: record.record_date,
        dataUrl: photoDataUrl
      })
      : null

    db.prepare(`
      UPDATE attendance_records
      SET punch_out_at = ?, break_minutes = ?, net_minutes = ?, status = 'completed',
          late_minutes = ?, early_leave_minutes = ?, punch_out_photo = COALESCE(?, punch_out_photo), updated_at = ?
      WHERE id = ?
    `).run(now, breakMinutes, netMinutes, lateMinutes, earlyLeaveMinutes, punchOutPhoto, nowIso(), record.id)

    logAudit(db, {
      actor: actor || "kiosk",
      entity: "attendance",
      entityId: record.id,
      action: "punch_out",
      details: { netMinutes, breakMinutes, ...(punchOutPhoto ? { hasPhoto: true } : {}) }
    })
    return attendanceResult(db, record.id)
  })
}

function correctAttendance(recordId, patch = {}, actor) {
  return withTransaction(db => {
    const existing = recordById(db, recordId)
    if (!existing) throw appError("attendance_not_found", "Attendance record not found.")

    const hasIn = patch.punchInAt !== undefined ? patch.punchInAt !== null : existing.punch_in_at !== null
    const punchInAt = hasIn
      ? toInteger(patch.punchInAt ?? existing.punch_in_at, { min: 0, max: 4_102_444_800_000 })
      : null

    const hasOut = patch.punchOutAt !== undefined ? patch.punchOutAt !== null : existing.punch_out_at !== null
    const punchOutAt = hasOut
      ? toInteger(patch.punchOutAt ?? existing.punch_out_at, { min: 0, max: 4_102_444_800_000 })
      : null

    if (!punchInAt && punchOutAt) throw appError("invalid_time_range", "Punch-out requires a punch-in time.")
    if (punchInAt && punchOutAt && punchOutAt <= punchInAt) {
      throw appError("invalid_time_range", "Punch-out must be after punch-in.")
    }

    const patchBreakChanged = patch.breakMinutes !== undefined &&
      Number(patch.breakMinutes) !== Number(existing.break_minutes)
    const requestedBreakMinutes = patch.breakMinutes !== undefined
      ? toInteger(patch.breakMinutes, { min: 0, max: 24 * 60, fallback: Number(existing.break_minutes ?? 0) })
      : Number(existing.break_minutes ?? 0)

    const openBreak = db
      .prepare("SELECT 1 FROM break_logs WHERE attendance_id = ? AND break_end_at IS NULL LIMIT 1")
      .get(existing.id)

    let breakMinutes
    if (!punchInAt) {
      db.prepare("DELETE FROM break_logs WHERE attendance_id = ?").run(existing.id)
      breakMinutes = 0
    } else if (punchOutAt) {
      // Closing an open break on punch-out keeps its duration. A late punch-out
      // correction must not orphan a running break or drop its minutes.
      if (openBreak) closeOpenBreak(db, existing.id, punchOutAt)
      if (patchBreakChanged) {
        db.prepare("DELETE FROM break_logs WHERE attendance_id = ?").run(existing.id)
        breakMinutes = requestedBreakMinutes
      } else {
        const loggedBreakMinutes = sumBreakMinutes(db, existing.id)
        breakMinutes = loggedBreakMinutes > 0 ? loggedBreakMinutes : Number(existing.break_minutes ?? 0)
      }
    } else if (patchBreakChanged) {
      // Only an explicit edit of break minutes may replace break logs.
      db.prepare("DELETE FROM break_logs WHERE attendance_id = ?").run(existing.id)
      breakMinutes = requestedBreakMinutes
    } else {
      breakMinutes = Number(existing.break_minutes ?? 0)
    }

    const netMinutes = punchInAt && punchOutAt
      ? Math.max(0, time.minutesBetween(punchInAt, punchOutAt) - breakMinutes)
      : 0

    const stillOnBreak = !punchOutAt && Boolean(openBreak) && !patchBreakChanged
    const status = punchOutAt ? "completed" : punchInAt ? (stillOnBreak ? "on_break" : "present") : "absent"

    const schedule = shiftSettings(db)
    const workingDay = shift.isWorkingDay(existing.record_date, schedule.workDays)
    const lateMinutes = workingDay && punchInAt
      ? shift.lateMinutesFor({
        punchInAt,
        recordDate: existing.record_date,
        shiftStartMinutes: schedule.shiftStartMinutes,
        graceMinutes: schedule.graceMinutes
      })
      : 0
    const earlyLeaveMinutes = workingDay && punchOutAt
      ? shift.earlyLeaveMinutesFor({
        punchOutAt,
        recordDate: existing.record_date,
        shiftEndMinutes: schedule.shiftEndMinutes,
        graceMinutes: schedule.graceMinutes
      })
      : 0

    db.prepare(`
      UPDATE attendance_records
      SET punch_in_at = ?, punch_out_at = ?, break_minutes = ?, net_minutes = ?, status = ?, notes = ?,
          late_minutes = ?, early_leave_minutes = ?, updated_at = ?
      WHERE id = ?
    `).run(
      punchInAt,
      punchOutAt,
      breakMinutes,
      netMinutes,
      status,
      patch.notes !== undefined ? optionalString(patch.notes, 500) : existing.notes,
      lateMinutes,
      earlyLeaveMinutes,
      nowIso(),
      existing.id
    )

    logAudit(db, {
      actor,
      entity: "attendance",
      entityId: existing.id,
      action: "corrected",
      details: {
        before: { punchInAt: existing.punch_in_at, punchOutAt: existing.punch_out_at, breakMinutes: existing.break_minutes },
        after: { punchInAt, punchOutAt, breakMinutes, netMinutes }
      }
    })

    return attendanceResult(db, existing.id)
  })
}

function deleteAttendance(recordId, actor) {
  return withTransaction(db => {
    const existing = recordById(db, recordId)
    if (!existing) throw appError("attendance_not_found", "Attendance record not found.")
    db.prepare("DELETE FROM attendance_records WHERE id = ?").run(existing.id)
    const root = defaultPhotoRoot()
    if (root) {
      if (existing.punch_in_photo) punchPhotos.deletePunchPhoto(root, existing.punch_in_photo)
      if (existing.punch_out_photo) punchPhotos.deletePunchPhoto(root, existing.punch_out_photo)
    }
    logAudit(db, {
      actor,
      entity: "attendance",
      entityId: existing.id,
      action: "deleted",
      details: { recordDate: existing.record_date, employeeId: existing.employee_id }
    })
    return { id: existing.id }
  })
}

function aggregateAttendance({ employeeId, fromDate, toDate, dailyHours = 8 } = {}) {
  const { where, params } = attendanceWhere({ employeeId, fromDate, toDate })
  const contracted = Math.max(0, Math.round((Number(dailyHours) || 0) * 60))

  const row = getDb()
    .prepare(`
      WITH daily_groups AS (
        SELECT
          a.employee_id,
          a.record_date,
          COUNT(*) AS day_total,
          MAX(CASE WHEN a.punch_out_at IS NOT NULL THEN 1 ELSE 0 END) AS is_worked_day,
          SUM(CASE WHEN a.punch_out_at IS NOT NULL THEN a.net_minutes ELSE 0 END) AS day_worked_minutes,
          SUM(CASE WHEN a.punch_out_at IS NOT NULL THEN a.break_minutes ELSE 0 END) AS day_break_minutes,
          SUM(CASE WHEN a.punch_in_at IS NOT NULL AND a.punch_out_at IS NULL THEN 1 ELSE 0 END) AS day_open_records
        FROM attendance_records a
        JOIN employees e ON e.id = a.employee_id
        ${where}
        GROUP BY a.employee_id, a.record_date
      )
      SELECT
        COALESCE(SUM(day_total), 0) AS total,
        COALESCE(SUM(is_worked_day), 0) AS worked_days,
        COALESCE(SUM(day_worked_minutes), 0) AS worked_minutes,
        COALESCE(SUM(day_break_minutes), 0) AS break_minutes,
        COALESCE(SUM(CASE WHEN day_worked_minutes > ? THEN day_worked_minutes - ? ELSE 0 END), 0) AS overtime_minutes,
        COALESCE(SUM(day_open_records), 0) AS open_records,
        MIN(record_date) AS first_date,
        MAX(record_date) AS last_date
      FROM daily_groups
    `)
    .get(...params, contracted, contracted)

  return {
    workedDays: Number(row?.worked_days ?? 0),
    workedMinutes: Number(row?.worked_minutes ?? 0),
    breakMinutes: Number(row?.break_minutes ?? 0),
    overtimeMinutes: Number(row?.overtime_minutes ?? 0),
    openRecords: Number(row?.open_records ?? 0),
    totalRecords: Number(row?.total ?? 0),
    firstDate: row?.first_date ?? null,
    lastDate: row?.last_date ?? null
  }
}



function monthKeysEndingAt(today, months = 6) {
  assertDateKey(today, "Today")
  const safeMonths = Math.min(24, Math.max(1, Math.round(Number(months) || 6)))
  const [year, month] = today.split("-").map(Number)
  const keys = []
  for (let offset = safeMonths - 1; offset >= 0; offset -= 1) {
    const date = new Date(year, month - 1 - offset, 1)
    keys.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`)
  }
  return keys
}


function absenceSummary({
  expectedDays = 0,
  presentDays = 0,
  activeEmployees = 0,
  workingDays = 0,
  workDaysPerWeek = 0
} = {}) {
  const toCount = value => Math.max(0, Math.round(Number(value) || 0))
  const expected = toCount(expectedDays)
  const present = toCount(presentDays)
  const absent = Math.max(0, expected - present)
  const rate = expected > 0 ? Math.round((absent / expected) * 1000) / 1000 : 0
  return {
    expectedDays: expected,
    presentDays: present,
    absentDays: absent,
    rate,
    activeEmployees: toCount(activeEmployees),
    workingDays: toCount(workingDays),
    workDaysPerWeek: toCount(workDaysPerWeek),
    hasData: expected > 0
  }
}


function sumDepartmentCosts(rows = []) {
  return rows.reduce(
    (total, row) => ({
      employees: total.employees + Number(row.employees ?? 0),
      slips: total.slips + Number(row.slips ?? 0),
      netAmountMinor: total.netAmountMinor + Number(row.netAmountMinor ?? 0),
      overtimeAmountMinor: total.overtimeAmountMinor + Number(row.overtimeAmountMinor ?? 0),
      overtimeMinutes: total.overtimeMinutes + Number(row.overtimeMinutes ?? 0),
      workedMinutes: total.workedMinutes + Number(row.workedMinutes ?? 0)
    }),
    { employees: 0, slips: 0, netAmountMinor: 0, overtimeAmountMinor: 0, overtimeMinutes: 0, workedMinutes: 0 }
  )
}

function dashboardInsights({ today = time.localDateKey(), months = 6 } = {}) {
  const db = getDb()
  const settings = shiftSettings(db)
  const monthKeys = monthKeysEndingAt(today, months)
  const safeMonths = monthKeys.length
  const rangeStart = `${monthKeys[0]}-01`
  const currentMonthStart = `${monthKeys[monthKeys.length - 1]}-01`
  const departmentExpr = "COALESCE(NULLIF(TRIM(p.department), ''), '-')"

  const departmentCosts = db
    .prepare(
      `
      SELECT
        ${departmentExpr} AS department,
        COUNT(DISTINCT p.employee_id) AS employees,
        COUNT(*) AS slips,
        SUM(p.net_amount_minor) AS net_amount_minor,
        SUM(p.overtime_amount_minor) AS overtime_amount_minor,
        SUM(p.overtime_minutes) AS overtime_minutes,
        SUM(p.worked_minutes) AS worked_minutes
      FROM payslips p
      WHERE p.period_start >= ? AND p.period_start <= ?
      GROUP BY ${departmentExpr}
      ORDER BY net_amount_minor DESC, department ASC
    `
    )
    .all(rangeStart, today)
    .map(row => ({
      department: String(row.department ?? "-"),
      employees: Number(row.employees ?? 0),
      slips: Number(row.slips ?? 0),
      netAmountMinor: Number(row.net_amount_minor ?? 0),
      overtimeAmountMinor: Number(row.overtime_amount_minor ?? 0),
      overtimeMinutes: Number(row.overtime_minutes ?? 0),
      workedMinutes: Number(row.worked_minutes ?? 0)
    }))

  const overtimeByMonth = new Map(
    db
      .prepare(
        `
        SELECT
          substr(p.period_start, 1, 7) AS month_key,
          SUM(p.overtime_minutes) AS overtime_minutes,
          SUM(p.overtime_amount_minor) AS overtime_amount_minor
        FROM payslips p
        WHERE p.period_start >= ? AND p.period_start <= ?
        GROUP BY month_key
      `
      )
      .all(rangeStart, today)
      .map(row => [
        String(row.month_key),
        {
          overtimeMinutes: Number(row.overtime_minutes ?? 0),
          overtimeAmountMinor: Number(row.overtime_amount_minor ?? 0)
        }
      ])
  )

  const overtimeTrend = monthKeys.map(monthKey => ({
    monthKey,
    overtimeMinutes: overtimeByMonth.get(monthKey)?.overtimeMinutes ?? 0,
    overtimeAmountMinor: overtimeByMonth.get(monthKey)?.overtimeAmountMinor ?? 0
  }))

  const payrollByMonth = new Map(
    db
      .prepare(
        `
        SELECT substr(COALESCE(NULLIF(p.payment_date, ''), p.period_start), 1, 7) AS month_key, SUM(p.net_amount_minor) AS net_amount_minor
        FROM payslips p
        WHERE p.period_start >= ? AND p.period_start <= ?
        GROUP BY month_key
      `
      )
      .all(rangeStart, today)
      .map(row => [String(row.month_key), Number(row.net_amount_minor ?? 0)])
  )

  const payrollTrend = monthKeys.map(monthKey => ({
    monthKey,
    netAmountMinor: payrollByMonth.get(monthKey) ?? 0
  }))

  const hoursByEmployee = db
    .prepare(
      `
      SELECT
        a.employee_id AS id,
        e.full_name AS name,
        e.employee_code AS code,
        COALESCE(e.department, '') AS department,
        SUM(CASE WHEN a.punch_out_at IS NOT NULL THEN a.net_minutes ELSE 0 END) AS minutes
      FROM attendance_records a
      JOIN employees e ON e.id = a.employee_id
      WHERE a.record_date >= ? AND a.record_date <= ? AND e.is_active = 1
      GROUP BY a.employee_id
      HAVING SUM(CASE WHEN a.punch_out_at IS NOT NULL THEN a.net_minutes ELSE 0 END) > 0
      ORDER BY minutes DESC
      LIMIT 10
    `
    )
    .all(currentMonthStart, today)
    .map(row => ({
      id: String(row.id),
      name: String(row.name ?? ""),
      code: String(row.code ?? ""),
      department: String(row.department ?? ""),
      minutes: Number(row.minutes ?? 0)
    }))

  const activeEmployeeRows = db
    .prepare("SELECT id, created_at FROM employees WHERE is_active = 1")
    .all()
  const activeEmployees = activeEmployeeRows.length
  // Absence can only be measured for finished days. Including today would count
  // every shift still in progress as an absence.
  const absenceTo = time.localDateKey(time.startOfLocalDay(today) - time.DAY_MS)
  const absenceHasDays = absenceTo >= currentMonthStart
  const workingDays = absenceHasDays
    ? shift.workingDayKeys(currentMonthStart, absenceTo, settings.workDays).length
    : 0
  const employeeStarts = new Map()
  let expectedDays = 0
  for (const employee of activeEmployeeRows) {
    const startKey = employeeStartKey(employee) || currentMonthStart
    employeeStarts.set(employee.id, startKey)
    if (!absenceHasDays) continue
    const fromKey = startKey > currentMonthStart ? startKey : currentMonthStart
    if (fromKey > absenceTo) continue
    expectedDays += shift.workingDayKeys(fromKey, absenceTo, settings.workDays).length
  }

  let presentDays = 0
  if (absenceHasDays) {
    const presentRows = db
      .prepare(
        `
        SELECT a.employee_id AS employee_id, a.record_date AS record_date
        FROM attendance_records a
        JOIN employees e ON e.id = a.employee_id
        WHERE a.record_date >= ? AND a.record_date <= ? AND a.punch_in_at IS NOT NULL AND e.is_active = 1
        GROUP BY a.employee_id, a.record_date
      `
      )
      .all(currentMonthStart, absenceTo)
    for (const row of presentRows) {
      const startKey = employeeStarts.get(row.employee_id)
      if (startKey && String(row.record_date) < startKey) continue
      if (shift.isWorkingDay(String(row.record_date), settings.workDays)) presentDays += 1
    }
  }

  const absence = absenceSummary({
    expectedDays,
    presentDays,
    activeEmployees,
    workingDays,
    workDaysPerWeek: settings.workDays.length
  })

  const openShiftsFrom = time.localDateKey(time.startOfLocalDay(today) - 365 * time.DAY_MS)
  const openShiftRows = db
    .prepare(
      `
      SELECT a.*, e.full_name AS employee_name
      FROM attendance_records a
      JOIN employees e ON e.id = a.employee_id
      WHERE a.record_date >= ? AND a.record_date < ?
        AND a.punch_in_at IS NOT NULL AND a.punch_out_at IS NULL
      ORDER BY a.record_date DESC, a.punch_in_at DESC
    `
    )
    .all(openShiftsFrom, today)
  const openShiftBreaks = breaksFor(db, openShiftRows.map(row => row.id))
  const openShiftNow = Date.now()
  const openShifts = openShiftRows.map(row => mapAttendance(row, openShiftBreaks.get(row.id) ?? [], openShiftNow))

  return {
    generatedAt: new Date().toISOString(),
    range: { fromDate: rangeStart, toDate: today, monthStart: currentMonthStart, months: safeMonths },
    departmentCosts,
    overtimeTrend,
    payrollTrend,
    hoursByEmployee,
    departmentCostsTotal: sumDepartmentCosts(departmentCosts),
    openShifts,
    absence
  }
}

function payslipWhere({ employeeId, fromDate, toDate, search } = {}) {
  const clauses = []
  const params = []
  const term = typeof search === "string" ? search.trim() : ""
  if (term) {
    const like = `%${term.replace(/[%_\\]/g, match => `\\${match}`)}%`
    clauses.push(
      "(number LIKE ? ESCAPE '\\' OR employee_name LIKE ? ESCAPE '\\' OR employee_code LIKE ? ESCAPE '\\' OR period_start LIKE ? ESCAPE '\\' OR period_end LIKE ? ESCAPE '\\')"
    )
    params.push(like, like, like, like, like)
  }
  if (employeeId) {
    clauses.push("employee_id = ?")
    params.push(String(employeeId))
  }
  if (fromDate) {
    clauses.push("period_end >= ?")
    params.push(assertDateKey(fromDate, "invalid_date"))
  }
  if (toDate) {
    clauses.push("period_start <= ?")
    params.push(assertDateKey(toDate, "invalid_date"))
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params }
}

function payslipQuery(db, filter = {}) {
  const { employeeId, fromDate, toDate, search, page, pageSize, limit, offset } = filter
  const { where, params } = payslipWhere({ employeeId, fromDate, toDate, search })
  const paged = page !== undefined || pageSize !== undefined || limit !== undefined || offset !== undefined
  const paging = paged ? resolvePage({ page, pageSize, limit, offset }) : null
  return db
    .prepare(
      `SELECT * FROM payslips ${where} ORDER BY period_end DESC, created_at DESC ${paging ? "LIMIT ? OFFSET ?" : ""}`
    )
    .all(...params, ...(paging ? [paging.limit, paging.offset] : []))
    .map(mapPayslip)
}

function listPayslips(filter = {}) {
  return payslipQuery(getDb(), filter)
}

function countPayslips(filter = {}) {
  const { where, params } = payslipWhere(filter)
  return Number(getDb().prepare(`SELECT COUNT(*) AS total FROM payslips ${where}`).get(...params)?.total ?? 0)
}

function payslipsPage(filter = {}, { withCount = true } = {}) {
  const paging = resolvePage(filter)
  return {
    rows: payslipQuery(getDb(), { ...filter, ...paging }),
    total: withCount ? countPayslips(filter) : null,
    page: paging.page,
    pageSize: paging.pageSize
  }
}

function nextPayslipNumber(db, year) {
  const prefix = `PS-${year}-`
  const row = db
    .prepare("SELECT number FROM payslips WHERE number LIKE ? ORDER BY number DESC LIMIT 1")
    .get(`${prefix}%`)
  const last = row ? Number(String(row.number).slice(prefix.length)) : 0
  const next = Number.isFinite(last) ? last + 1 : 1
  return `${prefix}${String(next).padStart(4, "0")}`
}

function savePayslip(input = {}, actor) {
  return withTransaction(db => {
    const employee = employeeRow(db, input.employeeId)
    if (!employee) throw appError("employee_not_found", "Employee not found.")

    const periodStart = assertDateKey(input.periodStart, "invalid_date")
    const periodEnd = assertDateKey(input.periodEnd, "invalid_date")
    if (periodEnd < periodStart) throw appError("invalid_date_range", "End date is before start date.")

    const baseSalaryMinor = toMinor(input.baseSalaryMinor)
    const overtimeAmountMinor = toMinor(input.overtimeAmountMinor)
    const bonusesMinor = toMinor(input.bonusesMinor)
    const deductionsMinor = toMinor(input.deductionsMinor)
    const netAmountMinor = Math.max(0, baseSalaryMinor + overtimeAmountMinor + bonusesMinor - deductionsMinor)

    const paymentMethod = PAYMENT_METHODS.includes(input.paymentMethod) ? input.paymentMethod : "bank_transfer"
    const paymentDate = input.paymentDate ? assertDateKey(input.paymentDate, "invalid_date") : ""
    const notes = optionalString(input.notes, 500)

    if (input.id) {
      const existing = db.prepare("SELECT * FROM payslips WHERE id = ?").get(String(input.id))
      if (!existing) throw appError("payslip_not_found", "Payslip not found.")
      if (toBoolean(existing.is_signed)) {
        throw appError("payslip_signed_locked", "Unsign the payslip before editing its financial data.")
      }
      const duplicate = db
        .prepare("SELECT number FROM payslips WHERE employee_id = ? AND period_start = ? AND period_end = ? AND id <> ?")
        .get(employee.id, periodStart, periodEnd, existing.id)
      if (duplicate) {
        throw appError(
          "payslip_period_exists",
          `A payslip (${duplicate.number}) already exists for this employee and period.`
        )
      }
      const update = db.prepare(`
        UPDATE payslips SET
          employee_id = ?, employee_name = ?, employee_code = ?, department = ?, salary_type = ?, base_rate_minor = ?,
          period_start = ?, period_end = ?, worked_days = ?, worked_minutes = ?, break_minutes = ?,
          overtime_minutes = ?, base_salary_minor = ?, overtime_amount_minor = ?,
          bonuses_minor = ?, deductions_minor = ?, net_amount_minor = ?, payment_date = ?, payment_method = ?,
          notes = ?, updated_at = ?
        WHERE id = ?
      `)
      const updateArgs = [
        employee.id,
        employee.full_name,
        employee.employee_code,
        employee.department,
        employee.salary_type,
        Number(employee.base_rate_minor),
        periodStart,
        periodEnd,
        toInteger(input.workedDays, { min: 0, max: 366 }),
        toInteger(input.workedMinutes, { min: 0, max: 366 * 24 * 60 }),
        toInteger(input.breakMinutes, { min: 0, max: 366 * 24 * 60 }),
        toInteger(input.overtimeMinutes, { min: 0, max: 366 * 24 * 60 }),
        baseSalaryMinor,
        overtimeAmountMinor,
        bonusesMinor,
        deductionsMinor,
        netAmountMinor,
        paymentDate,
        paymentMethod,
        notes,
        nowIso(),
        existing.id
      ]
      try {
        update.run(...updateArgs)
      } catch (error) {
        if (/UNIQUE constraint failed/i.test(String(error?.message ?? ""))) {
          throw appError("payslip_period_exists", "A payslip already exists for this employee and period.")
        }
        throw error
      }
      logAudit(db, { actor, entity: "payslip", entityId: existing.id, action: "updated", details: { netAmountMinor } })
      return mapPayslip(db.prepare("SELECT * FROM payslips WHERE id = ?").get(existing.id))
    }

    const duplicate = db
      .prepare("SELECT number FROM payslips WHERE employee_id = ? AND period_start = ? AND period_end = ?")
      .get(employee.id, periodStart, periodEnd)
    if (duplicate) {
      throw appError(
        "payslip_period_exists",
        `A payslip (${duplicate.number}) already exists for this employee and period.`
      )
    }

    const id = newId("ps")
    const number = nextPayslipNumber(db, Number(periodEnd.slice(0, 4)))
    const insert = db.prepare(`
      INSERT INTO payslips (
        id, number, employee_id, employee_name, employee_code, department, salary_type, base_rate_minor,
        period_start, period_end, worked_days, worked_minutes, break_minutes, overtime_minutes,
        base_salary_minor, overtime_amount_minor, bonuses_minor, deductions_minor, net_amount_minor,
        payment_date, payment_method, notes, is_signed, signed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
    `)
    const createdAt = nowIso()
    const insertArgs = [
      id,
      number,
      employee.id,
      employee.full_name,
      employee.employee_code,
      employee.department,
      employee.salary_type,
      Number(employee.base_rate_minor),
      periodStart,
      periodEnd,
      toInteger(input.workedDays, { min: 0, max: 366 }),
      toInteger(input.workedMinutes, { min: 0, max: 366 * 24 * 60 }),
      toInteger(input.breakMinutes, { min: 0, max: 366 * 24 * 60 }),
      toInteger(input.overtimeMinutes, { min: 0, max: 366 * 24 * 60 }),
      baseSalaryMinor,
      overtimeAmountMinor,
      bonusesMinor,
      deductionsMinor,
      netAmountMinor,
      paymentDate,
      paymentMethod,
      notes,
      createdAt,
      createdAt
    ]

    try {
      insert.run(...insertArgs)
    } catch (error) {
      if (/UNIQUE constraint failed/i.test(String(error?.message ?? ""))) {
        throw appError("payslip_period_exists", "A payslip already exists for this employee and period.")
      }
      throw error
    }

    logAudit(db, { actor, entity: "payslip", entityId: id, action: "created", details: { number, netAmountMinor } })
    return mapPayslip(db.prepare("SELECT * FROM payslips WHERE id = ?").get(id))
  })
}

function setPayslipSigned(id, isSigned, actor) {
  return withTransaction(db => {
    const existing = db.prepare("SELECT * FROM payslips WHERE id = ?").get(String(id ?? ""))
    if (!existing) throw appError("payslip_not_found", "Payslip not found.")
    const signed = toBoolean(isSigned)
    db.prepare("UPDATE payslips SET is_signed = ?, signed_at = ?, updated_at = ? WHERE id = ?")
      .run(signed ? 1 : 0, signed ? nowIso() : null, nowIso(), existing.id)
    logAudit(db, { actor, entity: "payslip", entityId: existing.id, action: signed ? "signed" : "unsigned" })
    return mapPayslip(db.prepare("SELECT * FROM payslips WHERE id = ?").get(existing.id))
  })
}

function deletePayslip(id, actor) {
  return withTransaction(db => {
    const existing = db.prepare("SELECT * FROM payslips WHERE id = ?").get(String(id ?? ""))
    if (!existing) throw appError("payslip_not_found", "Payslip not found.")
    if (toBoolean(existing.is_signed)) {
      throw appError("payslip_signed_locked", "Unsign the payslip before deleting it.")
    }
    db.prepare("DELETE FROM payslips WHERE id = ?").run(existing.id)
    logAudit(db, { actor, entity: "payslip", entityId: existing.id, action: "deleted", details: { number: existing.number } })
    return { id: existing.id }
  })
}


function employeeStartKey(row) {
  const created = String(row?.created_at ?? "").slice(0, 10)
  return time.isValidDateKey(created) ? created : ""
}

function periodRange(fromDate, toDate) {
  const from = assertDateKey(fromDate, "invalid_date")
  const to = assertDateKey(toDate, "invalid_date")
  if (to < from) throw appError("invalid_date_range", "End date is before start date.")
  if (time.inclusiveDayCount(from, to) > 366) {
    throw appError("invalid_date_range", "The requested period is longer than a year.")
  }
  return { from, to }
}


function recalculatePeriod({ fromDate, toDate, actor } = {}) {
  const { from, to } = periodRange(fromDate, toDate)
  return withTransaction(db => {
    const schedule = shiftSettings(db)
    const rows = db
      .prepare("SELECT * FROM attendance_records WHERE record_date >= ? AND record_date <= ?")
      .all(from, to)
    const update = db.prepare(
      "UPDATE attendance_records SET late_minutes = ?, early_leave_minutes = ?, updated_at = ? WHERE id = ?"
    )
    const stamp = nowIso()
    let updated = 0

    for (const row of rows) {
      if (row.punch_in_at === null) {
        if (Number(row.late_minutes ?? 0) !== 0 || Number(row.early_leave_minutes ?? 0) !== 0) {
          update.run(0, 0, stamp, row.id)
          updated += 1
        }
        continue
      }

      const workingDay = shift.isWorkingDay(row.record_date, schedule.workDays)
      const lateMinutes = workingDay
        ? shift.lateMinutesFor({
          punchInAt: Number(row.punch_in_at),
          recordDate: row.record_date,
          shiftStartMinutes: schedule.shiftStartMinutes,
          graceMinutes: schedule.graceMinutes
        })
        : 0
      const earlyLeaveMinutes = workingDay && row.punch_out_at !== null
        ? shift.earlyLeaveMinutesFor({
          punchOutAt: Number(row.punch_out_at),
          recordDate: row.record_date,
          shiftEndMinutes: schedule.shiftEndMinutes,
          graceMinutes: schedule.graceMinutes
        })
        : 0

      if (
        Number(row.late_minutes ?? 0) !== lateMinutes ||
        Number(row.early_leave_minutes ?? 0) !== earlyLeaveMinutes
      ) {
        update.run(lateMinutes, earlyLeaveMinutes, stamp, row.id)
        updated += 1
      }
    }

    logAudit(db, {
      actor,
      entity: "attendance",
      entityId: null,
      action: "recalculated",
      details: { fromDate: from, toDate: to, updated }
    })

    return { fromDate: from, toDate: to, updated }
  })
}


function monthCloseReport({ fromDate, toDate } = {}) {
  const { from, to } = periodRange(fromDate, toDate)
  const asOf = time.localDateKey()
  const effectiveTo = to > asOf ? asOf : to
  const db = getDb()
  const settings = shiftSettings(db)

  const employeeRows = db.prepare("SELECT * FROM employees ORDER BY full_name").all()
  const attendanceRows = db
    .prepare("SELECT * FROM attendance_records WHERE record_date >= ? AND record_date <= ?")
    .all(from, to)

  const recordsByEmployee = new Map()
  for (const row of attendanceRows) {
    const list = recordsByEmployee.get(row.employee_id) ?? []
    list.push(row)
    recordsByEmployee.set(row.employee_id, list)
  }

  const totals = {
    requiredDays: 0,
    presentDays: 0,
    absentDays: 0,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    workedMinutes: 0,
    overtimeMinutes: 0,
    openRecords: 0
  }

  const employees = []

  for (const employeeRow of employeeRows) {
    const employee = mapEmployee(employeeRow)
    const records = recordsByEmployee.get(employee.id) ?? []

    const startKey = employeeStartKey(employeeRow)
    const requiredStart = startKey && startKey > from ? startKey : from
    const requiredDates = new Set(shift.workingDayKeys(requiredStart, effectiveTo, settings.workDays))

    const presentDates = new Set()
    let lateMinutes = 0
    let earlyLeaveMinutes = 0
    let workedMinutes = 0
    let overtimeMinutes = 0
    let openRecords = 0
    let absentMarkedDays = 0

    for (const record of records) {
      if (record.punch_in_at === null) {
        if (record.status === "absent") absentMarkedDays += 1
        continue
      }

      presentDates.add(record.record_date)
      const workingDay = requiredDates.has(record.record_date)

      if (workingDay) {
        lateMinutes += shift.lateMinutesFor({
          punchInAt: Number(record.punch_in_at),
          recordDate: record.record_date,
          shiftStartMinutes: settings.shiftStartMinutes,
          graceMinutes: settings.graceMinutes
        })
      }

      if (record.punch_out_at === null) {
        openRecords += 1
        continue
      }

      if (workingDay) {
        earlyLeaveMinutes += shift.earlyLeaveMinutesFor({
          punchOutAt: Number(record.punch_out_at),
          recordDate: record.record_date,
          shiftEndMinutes: settings.shiftEndMinutes,
          graceMinutes: settings.graceMinutes
        })
      }

      const netMinutes = Number(record.net_minutes ?? 0)
      workedMinutes += netMinutes
      overtimeMinutes += time.overtimeMinutesForDay(netMinutes, settings.defaultDailyHours)
    }

    const presentDays = [...presentDates].filter(key => requiredDates.has(key)).length
    const absentDays = Math.max(0, requiredDates.size - presentDays)
    const hasActivity = requiredDates.size > 0 || presentDays > 0 || openRecords > 0 || records.length > 0

    if (!hasActivity) continue

    const row = {
      employeeId: employee.id,
      employeeCode: employee.employeeCode,
      employeeName: employee.fullName,
      department: employee.department,
      isActive: employee.isActive,
      requiredDays: requiredDates.size,
      presentDays,
      absentDays,
      absentMarkedDays,
      lateMinutes,
      earlyLeaveMinutes,
      workedMinutes,
      overtimeMinutes,
      openRecords
    }

    employees.push(row)
    totals.requiredDays += row.requiredDays
    totals.presentDays += row.presentDays
    totals.absentDays += row.absentDays
    totals.lateMinutes += row.lateMinutes
    totals.earlyLeaveMinutes += row.earlyLeaveMinutes
    totals.workedMinutes += row.workedMinutes
    totals.overtimeMinutes += row.overtimeMinutes
    totals.openRecords += row.openRecords
  }

  return {
    periodStart: from,
    periodEnd: to,
    asOf: effectiveTo,
    shift: {
      startMinutes: settings.shiftStartMinutes,
      endMinutes: settings.shiftEndMinutes,
      graceMinutes: settings.graceMinutes,
      workDays: settings.workDays
    },
    employees,
    totals
  }
}


function markAbsences({ fromDate, toDate, actor } = {}) {
  const { from, to } = periodRange(fromDate, toDate)
  const today = time.localDateKey()
  const effectiveTo = to > today ? today : to
  if (effectiveTo < from) return { fromDate: from, toDate: to, inserted: 0, asOf: effectiveTo }
  return withTransaction(db => {
    const settings = shiftSettings(db)
    const employees = db.prepare("SELECT * FROM employees WHERE is_active = 1 ORDER BY full_name").all()
    const existing = new Set(
      db
        .prepare("SELECT employee_id, record_date FROM attendance_records WHERE record_date >= ? AND record_date <= ?")
        .all(from, to)
        .map(row => `${row.employee_id}|${row.record_date}`)
    )

    const insert = db.prepare(`
      INSERT INTO attendance_records
        (id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes, status, notes, created_at, updated_at, late_minutes, early_leave_minutes)
      VALUES (?, ?, ?, NULL, NULL, 0, 0, 'absent', '', ?, ?, 0, 0)
    `)

    const stamp = nowIso()
    let inserted = 0

    for (const employeeRow of employees) {
      const employee = mapEmployee(employeeRow)
      const startKey = employeeStartKey(employeeRow)
      const requiredStart = startKey && startKey > from ? startKey : from

      for (const key of shift.workingDayKeys(requiredStart, effectiveTo, settings.workDays)) {
        if (existing.has(`${employee.id}|${key}`)) continue
        const result = insert.run(newId("att"), employee.id, key, stamp, stamp)
        if (Number(result?.changes ?? 0) > 0) inserted += 1
      }
    }

    if (inserted > 0) {
      logAudit(db, {
        actor,
        entity: "attendance",
        entityId: null,
        action: "absences_marked",
        details: { fromDate: from, toDate: to, inserted }
      })
    }

    return { fromDate: from, toDate: to, inserted, asOf: effectiveTo }
  })
}


function clearAbsences({ fromDate, toDate, actor } = {}) {
  const { from, to } = periodRange(fromDate, toDate)
  return withTransaction(db => {
    const result = db
      .prepare(
        "DELETE FROM attendance_records WHERE status = 'absent' AND punch_in_at IS NULL AND record_date >= ? AND record_date <= ?"
      )
      .run(from, to)
    const deleted = Number(result?.changes ?? 0)

    if (deleted > 0) {
      logAudit(db, {
        actor,
        entity: "attendance",
        entityId: null,
        action: "absences_cleared",
        details: { fromDate: from, toDate: to, deleted }
      })
    }

    return { fromDate: from, toDate: to, deleted }
  })
}

function dataCounts() {
  const db = getDb()
  const count = sql => Number(db.prepare(sql).get()?.total ?? 0)
  return {
    employees: count("SELECT COUNT(*) AS total FROM employees"),
    attendance: count("SELECT COUNT(*) AS total FROM attendance_records"),
    payslips: count("SELECT COUNT(*) AS total FROM payslips")
  }
}

function logDatabaseRestore(actor, details = {}) {
  logAudit(getDb(), { actor, entity: "database", entityId: null, action: "restored", details })
}

function exportAll() {
  const db = getDb()
  return {
    settings: { ...mapSettings(rawSettingsRow(db)), passwordHash: rawSettingsRow(db).admin_password_hash },
    employees: db.prepare("SELECT * FROM employees ORDER BY created_at").all().map(row => ({
      ...mapEmployee(row),
      pinHash: row.pin_hash ?? ""
    })),
    attendance: attendanceQuery(db, {}),
    payslips: payslipQuery(db, {})
  }
}

function importAll(data, actor) {
  return withTransaction(db => {
    db.exec("DELETE FROM break_logs")
    db.exec("DELETE FROM attendance_records")
    db.exec("DELETE FROM payslips")
    db.exec("DELETE FROM employees")

    const insertEmployee = db.prepare(`
      INSERT INTO employees (id, full_name, employee_code, phone, department, salary_type, base_rate_minor, is_active, pin_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const employee of data.employees) {
      insertEmployee.run(
        employee.id,
        employee.fullName,
        employee.employeeCode,
        employee.phone ?? "",
        employee.department ?? "",
        SALARY_TYPES.includes(employee.salaryType) ? employee.salaryType : "custom",
        toMinor(employee.baseRateMinor),
        employee.isActive ? 1 : 0,
        employee.pinHash ?? "",
        employee.createdAt ?? nowIso(),
        employee.updatedAt ?? employee.createdAt ?? nowIso()
      )
    }

    const insertAttendance = db.prepare(`
      INSERT INTO attendance_records
        (id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes, status, notes, created_at, updated_at, late_minutes, early_leave_minutes, punch_in_photo, punch_out_photo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertBreak = db.prepare(`
      INSERT INTO break_logs (id, attendance_id, break_start_at, break_end_at, duration_minutes)
      VALUES (?, ?, ?, ?, ?)
    `)
    for (const record of data.attendance) {
      insertAttendance.run(
        record.id,
        record.employeeId,
        record.recordDate,
        record.punchInAt ?? null,
        record.punchOutAt ?? null,
        toInteger(record.breakMinutes, { min: 0, max: 24 * 60 }),
        toInteger(record.netMinutes, { min: 0, max: 24 * 60 }),
        ATTENDANCE_STATUSES.includes(record.status) ? record.status : "present",
        record.notes ?? "",
        record.createdAt ?? nowIso(),
        record.updatedAt ?? nowIso(),
        toInteger(record.lateMinutes ?? 0, { min: 0, max: 24 * 60 }),
        toInteger(record.earlyLeaveMinutes ?? 0, { min: 0, max: 24 * 60 }),
        record.punchInPhoto ?? null,
        record.punchOutPhoto ?? null
      )
      for (const breakRow of record.breaks ?? []) {
        insertBreak.run(
          breakRow.id ?? newId("brk"),
          record.id,
          Number(breakRow.breakStartAt),
          breakRow.breakEndAt ?? null,
          toInteger(breakRow.durationMinutes, { min: 0, max: 24 * 60 })
        )
      }
    }

    const insertPayslip = db.prepare(`
      INSERT INTO payslips (
        id, number, employee_id, employee_name, employee_code, department, salary_type, base_rate_minor,
        period_start, period_end, worked_days, worked_minutes, break_minutes, overtime_minutes,
        base_salary_minor, overtime_amount_minor, bonuses_minor, deductions_minor, net_amount_minor,
        payment_date, payment_method, notes, is_signed, signed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const seenPayslipPeriods = new Set()
    const payslipsToImport = []
    let skippedPayslips = 0
    for (const payslip of [...data.payslips].sort((a, b) =>
      String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""))
    )) {
      const key = `${payslip.employeeId}|${payslip.periodStart}|${payslip.periodEnd}`
      if (seenPayslipPeriods.has(key)) {
        skippedPayslips += 1
        continue
      }
      seenPayslipPeriods.add(key)
      payslipsToImport.push(payslip)
    }
    for (const payslip of payslipsToImport) {
      insertPayslip.run(
        payslip.id,
        payslip.number,
        payslip.employeeId,
        payslip.employeeName,
        payslip.employeeCode,
        payslip.department ?? "",
        SALARY_TYPES.includes(payslip.salaryType) ? payslip.salaryType : "custom",
        toMinor(payslip.baseRateMinor),
        payslip.periodStart,
        payslip.periodEnd,
        toInteger(payslip.workedDays, { min: 0, max: 366 }),
        toInteger(payslip.workedMinutes, { min: 0, max: 366 * 24 * 60 }),
        toInteger(payslip.breakMinutes, { min: 0, max: 366 * 24 * 60 }),
        toInteger(payslip.overtimeMinutes, { min: 0, max: 366 * 24 * 60 }),
        toMinor(payslip.baseSalaryMinor),
        toMinor(payslip.overtimeAmountMinor),
        toMinor(payslip.bonusesMinor),
        toMinor(payslip.deductionsMinor),
        toMinor(payslip.netAmountMinor),
        payslip.paymentDate ?? "",
        PAYMENT_METHODS.includes(payslip.paymentMethod) ? payslip.paymentMethod : "bank_transfer",
        payslip.notes ?? "",
        payslip.isSigned ? 1 : 0,
        payslip.signedAt ?? null,
        payslip.createdAt ?? nowIso(),
        payslip.createdAt ?? nowIso()
      )
    }

    if (data.settings?.passwordHash) {
      db.prepare("UPDATE company_settings SET admin_password_hash = ?, is_configured = ? WHERE id = 1")
        .run(data.settings.passwordHash, data.settings.isConfigured ? 1 : 0)
    }
    updateSettingsInTransaction(db, data.settings ?? {})

    logAudit(db, {
      actor,
      entity: "database",
      entityId: null,
      action: "restored",
      details: skippedPayslips > 0 ? { skippedPayslips } : {}
    })
    return { ok: true, skippedPayslips }
  })
}

function updateSettingsInTransaction(db, settings) {
  const current = rawSettingsRow(db)

  let shiftPatch
  try {
    shiftPatch = resolveShiftSettings(settings, current)
  } catch {
    shiftPatch = resolveShiftSettings({}, current)
  }

  db.prepare(`
    UPDATE company_settings SET
      company_name = ?, owner_name = ?, owner_role = ?, currency = ?, currency_decimals = ?,
      default_daily_hours = ?, standard_work_days = ?, overtime_multiplier = ?,
      shift_start_minutes = ?, shift_end_minutes = ?, grace_minutes = ?, work_days = ?,
      is_configured = ?, updated_at = ?
    WHERE id = 1
  `).run(
    settings.companyName ?? current.company_name,
    settings.ownerName ?? current.owner_name,
    settings.ownerRole ?? current.owner_role,
    settings.currency ?? current.currency,
    toInteger(settings.currencyDecimals ?? current.currency_decimals, { min: 0, max: 4, fallback: 3 }),
    toNumber(settings.defaultDailyHours ?? current.default_daily_hours, { min: 1, max: 24, fallback: 8 }),
    toInteger(settings.standardWorkDays ?? current.standard_work_days, { min: 1, max: 31, fallback: 26 }),
    toNumber(settings.overtimeMultiplier ?? current.overtime_multiplier, { min: 0, max: 10, fallback: 1.25 }),
    shiftPatch.shift_start_minutes,
    shiftPatch.shift_end_minutes,
    shiftPatch.grace_minutes,
    shiftPatch.work_days,
    settings.isConfigured ?? Boolean(current.is_configured) ? 1 : 0,
    nowIso()
  )
}

module.exports = {
  SALARY_TYPES,
  PAYMENT_METHODS,
  listAuditLogs,
  getSettings,
  updateSettings,
  getPasswordHash,
  setPasswordHash,
  getEmployee,
  listEmployees,
  listPublicEmployees,
  saveEmployee,
  setEmployeeActive,
  deleteEmployee,
  listAttendance,
  todayRecords,
  punchIn,
  startBreak,
  endBreak,
  punchOut,
  correctAttendance,
  deleteAttendance,
  aggregateAttendance,
  recalculatePeriod,
  monthCloseReport,
  markAbsences,
  clearAbsences,
  listPayslips,
  savePayslip,
  setPayslipSigned,
  deletePayslip,
  exportAll,
  attendancePage,
  countAttendance,
  payslipsPage,
  countPayslips,
  dashboardInsights,
  monthKeysEndingAt,
  absenceSummary,
  sumDepartmentCosts,
  dataCounts,
  logDatabaseRestore,
  importAll
}
