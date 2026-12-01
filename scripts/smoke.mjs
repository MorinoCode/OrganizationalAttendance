#!/usr/bin/env node

import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dataDir = path.join(root, ".smoke-data")
const printTraceFile = path.join(dataDir, "print-receipt.json")
const vitePort = Number(process.env.SMOKE_VITE_PORT || 5199)
const cdpPort = Number(process.env.SMOKE_CDP_PORT || 9450)
const PASSWORD = "Smoke#2026pass"
const viteBin = path.join(root, "node_modules", "vite", "bin", "vite.js")
const packaged = process.argv.includes("--packaged")

const children = []
const startedAt = Date.now()
const results = []

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function log(message) {
  console.log(`[smoke] ${message}`)
}

function assertPortFree(port, label) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", error =>
      reject(new Error(`${label} port ${port} is already in use (${error.code}); a previous app instance is still running`))
    )
    server.once("listening", () => server.close(() => resolve()))
    server.listen(port, "127.0.0.1")
  })
}

async function waitForPortRelease(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await assertPortFree(port, "CDP")
      return true
    } catch {
      await sleep(300)
    }
  }
  return false
}

function pass(name, detail) {
  results.push({ name, ok: true, detail })
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ""}`)
}

function fail(name, detail) {
  results.push({ name, ok: false, detail })
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`)
  throw new Error(`${name}: ${detail}`)
}

function startProcess(label, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
    shell: options.shell ?? process.platform === "win32"
  })
  const logFile = path.join(root, ".smoke-tmp", `${label}.log`)
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const stream = fs.createWriteStream(logFile)
  child.stdout?.pipe(stream)
  child.stderr?.pipe(stream)
  children.push({ label, child, logFile })
  return child
}

function stopChildren() {
  for (const { child } of children.reverse()) {
    if (!child || child.exitCode !== null) continue
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
      } else {
        child.kill("SIGTERM")
      }
    } catch {
    }
  }
}

function request(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, res => {
        let body = ""
        res.on("data", chunk => (body += chunk))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
      })
      .on("error", reject)
  })
}

async function waitFor(readiness, label, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await readiness()
      if (value) return value
    } catch {
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function prebundleViteDependencies() {
  const result = spawnSync(process.execPath, [viteBin, "optimize", "--force"], {
    cwd: root,
    encoding: "utf8",
    env: process.env
  })
  if (result.status !== 0) {
    const detail = `${result.stdout || ""}\n${result.stderr || ""}`.trim().split("\n").slice(-5).join(" ")
    throw new Error(`vite dependency pre-bundle failed (${result.status ?? result.signal}): ${detail}`)
  }
}

async function warmDevServer() {
  await request(`http://127.0.0.1:${vitePort}/@vite/client`)
  const html = await request(`http://127.0.0.1:${vitePort}/`)
  const entry = /<script[^>]+src="([^"]*\/src\/renderer\/main\.tsx)"/.exec(html.body)?.[1]
  await request(new URL(entry || "/src/renderer/main.tsx", `http://127.0.0.1:${vitePort}/`).toString())
}

function findPackagedExecutable() {
  const dir = path.join(root, "release", "win-unpacked")
  if (!fs.existsSync(dir)) {
    throw new Error("packaged build not found: run `npm run dist:dir` first")
  }
  const executable = fs
    .readdirSync(dir)
    .find(name => name.toLowerCase().endsWith(".exe") && name.toLowerCase() !== "elevate.exe")
  if (!executable) throw new Error(`no application executable in ${path.relative(root, dir)}`)
  return path.join(dir, executable)
}

const isAppPage = item => item.type === "page" && /^(http|file):/.test(String(item.url || ""))

async function connectToPage() {
  const targets = await waitFor(async () => {
    const { body } = await request(`http://127.0.0.1:${cdpPort}/json/list`)
    const list = JSON.parse(body)
    return list.find(isAppPage) ? list : null
  }, "renderer page")

  const target = targets.find(isAppPage)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve)
    socket.addEventListener("error", reject)
  })

  let nextId = 1
  const pending = new Map()
  const consoleErrors = []
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data)
    if (!message.id) {
      if (message.method === "Runtime.exceptionThrown") {
        consoleErrors.push(message.params?.exceptionDetails?.exception?.description ?? "uncaught exception")
      }
      if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
        consoleErrors.push((message.params.args ?? []).map(arg => arg.value ?? arg.description ?? "").join(" "))
      }
      return
    }
    const handler = pending.get(message.id)
    if (handler) {
      pending.delete(message.id)
      handler(message)
    }
  })

  const send = (method, params = {}) => {
    const id = nextId++
    socket.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) =>
      pending.set(id, message => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)))
    )
  }

  await send("Runtime.enable")
  return { send, close: () => socket.close(), consoleErrors }
}

async function evaluate(client, expression, timeoutMs = 60_000) {
  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      const result = await client.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: timeoutMs
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
      }
      return result.result.value ?? result.result.description
    } catch (error) {
      if (/execution context/i.test(error.message) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 300))
        continue
      }
      throw error
    }
  }
}

function seedDatabase() {
  fs.rmSync(dataDir, { recursive: true, force: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const database = require(path.join(root, "src/main/db/index.cjs"))
  const repositories = require(path.join(root, "src/main/db/repositories.cjs"))
  const auth = require(path.join(root, "src/main/lib/auth.cjs"))

  database.initDatabaseFromFile(path.join(dataDir, "hozor_ghiab.db"))
  repositories.updateSettings(
    {
      companyName: "Smoke Test Co",
      ownerName: "Smoke Owner",
      ownerRole: "Manager",
      currency: "KWD",
      currencyDecimals: 3,
      workDays: [0, 1, 2, 3, 4, 5, 6],
      isConfigured: true
    },
    "smoke"
  )
  repositories.setPasswordHash(auth.hashPassword(PASSWORD), "smoke")

  const first = repositories.saveEmployee(
    { fullName: "سمير التميمي", employeeCode: "SM-1", department: "Operations", salaryType: "hourly", baseRateMinor: 5000 },
    "smoke"
  )
  const second = repositories.saveEmployee(
    { fullName: "هند العلي", employeeCode: "SM-2", department: "Sales", salaryType: "hourly", baseRateMinor: 6000 },
    "smoke"
  )
  const third = repositories.saveEmployee(
    { fullName: "ريم السالم", employeeCode: "SM-3", department: "Operations", salaryType: "hourly", baseRateMinor: 5500 },
    "smoke"
  )
  const fourth = repositories.saveEmployee(
    { fullName: "فاطمة الزهراني", employeeCode: "SM-4", department: "Support", salaryType: "hourly", baseRateMinor: 5200 },
    "smoke"
  )

  const today = new Date()
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 8, 0, 0)
  const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`
  const monthStartKey = `${todayKey.slice(0, 7)}-01`
  const shiftStart = yesterday.getTime()
  for (const employee of [first, second]) {
    repositories.punchIn(employee.id, { now: shiftStart })
    repositories.punchOut(employee.id, { now: shiftStart + 8 * 60 * 60 * 1000 })
  }

  const payslip = repositories.savePayslip(
    {
      employeeId: second.id,
      periodStart: todayKey,
      periodEnd: todayKey,
      workedDays: 1,
      workedMinutes: 8 * 60,
      overtimeMinutes: 180,
      overtimeAmountMinor: 3_600,
      baseSalaryMinor: 25_000,
      paymentMethod: "bank_transfer"
    },
    "smoke"
  )

  const previous = new Date(today.getFullYear(), today.getMonth() - 1, 1)
  const previousKey = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, "0")}`
  repositories.savePayslip(
    {
      employeeId: first.id,
      periodStart: `${previousKey}-01`,
      periodEnd: `${previousKey}-28`,
      workedDays: 20,
      workedMinutes: 20 * 8 * 60,
      overtimeMinutes: 60,
      overtimeAmountMinor: 1_200,
      baseSalaryMinor: 30_000,
      paymentMethod: "cash"
    },
    "smoke"
  )

  const db = database.getDb()
  const seededAt = `${monthStartKey}T12:00:00.000Z`
  for (const employee of [first, second, third, fourth]) {
    db.prepare("UPDATE employees SET created_at = ? WHERE id = ?").run(seededAt, employee.id)
  }
  // SM-4 starts this real smoke run already 40 minutes into a shift and 30
  // minutes into a break, so the kiosk must show break=30 and net=10.
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  db.prepare(`
    INSERT INTO attendance_records (
      id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes,
      late_minutes, early_leave_minutes, status, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, 0, 0, 0, 0, 'on_break', '', ?, ?)
  `).run("smoke-sm4-open", fourth.id, todayKey, now - 40 * 60_000, nowIso, nowIso)
  db.prepare(`
    INSERT INTO break_logs (id, attendance_id, break_start_at, break_end_at, duration_minutes)
    VALUES (?, ?, ?, NULL, 0)
  `).run("smoke-sm4-break", "smoke-sm4-open", now - 30 * 60_000)

  // Real-scale data for the unpaged dashboard/report path: 33k rows in the
  // previous year, outside the report's default 30-day window.
  const BULK_ROWS = 33_010
  const bulkFrom = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 300)
  const bulkTo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 60)
  const dateKey = date =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
  const insertBulk = db.prepare(`
    INSERT INTO attendance_records (
      id, employee_id, record_date, punch_in_at, punch_out_at, break_minutes, net_minutes,
      late_minutes, early_leave_minutes, status, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 0, 480, 0, 0, 'completed', '', ?, ?)
  `)
  db.exec("BEGIN")
  for (let index = 0; index < BULK_ROWS; index += 1) {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 60 - Math.floor(index / 140), 8, 0, 0)
    const start = date.getTime()
    insertBulk.run(`smoke-bulk-${index}`, first.id, dateKey(date), start, start + 8 * 60 * 60 * 1000, nowIso, nowIso)
  }
  db.exec("COMMIT")
  const bulkRows = repositories.listAttendance({ fromDate: dateKey(bulkFrom), toDate: dateKey(bulkTo) })
  if (bulkRows.length !== BULK_ROWS) {
    throw new Error(`large attendance range returned ${bulkRows.length} of ${BULK_ROWS} rows`)
  }

  const departmentRows = db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(department), ''), '-') AS department,
              COUNT(DISTINCT employee_id) AS employees,
              COUNT(*) AS slips,
              SUM(net_amount_minor) AS net,
              SUM(overtime_minutes) AS overtime_minutes,
              SUM(overtime_amount_minor) AS overtime_amount_minor
       FROM payslips
       GROUP BY department
       ORDER BY net DESC, department ASC`
    )
    .all()
  const overtimeRows = db
    .prepare(
      `SELECT substr(period_start, 1, 7) AS month,
              SUM(overtime_minutes) AS minutes,
              SUM(overtime_amount_minor) AS amount
       FROM payslips
       GROUP BY month
       ORDER BY month`
    )
    .all()
  const presentDays = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT a.employee_id, a.record_date
           FROM attendance_records a
           JOIN employees e ON e.id = a.employee_id
           WHERE a.record_date >= ? AND a.record_date <= ? AND a.punch_in_at IS NOT NULL AND e.is_active = 1
           GROUP BY a.employee_id, a.record_date
         )`
      )
      .get(monthStartKey, yesterdayKey).n
  )
  const workingDays = Math.max(0, today.getDate() - 1) // finished days only; every day is a working day here
  const activeEmployees = 4
  const expectedDays = workingDays * activeEmployees
  const absentDays = Math.max(0, expectedDays - presentDays)

  const expected = {
    departments: departmentRows.map(row => ({
      department: String(row.department),
      employees: Number(row.employees),
      slips: Number(row.slips),
      netAmountMinor: Number(row.net),
      overtimeMinutes: Number(row.overtime_minutes),
      overtimeAmountMinor: Number(row.overtime_amount_minor)
    })),
    totalNetMinor: departmentRows.reduce((total, row) => total + Number(row.net), 0),
    totalOvertimeMinutes: departmentRows.reduce((total, row) => total + Number(row.overtime_minutes), 0),
    totalOvertimeAmountMinor: departmentRows.reduce((total, row) => total + Number(row.overtime_amount_minor), 0),
    overtimeMonths: overtimeRows.map(row => ({
      month: String(row.month),
      minutes: Number(row.minutes),
      amountMinor: Number(row.amount)
    })),
    absence: {
      workingDays,
      expectedDays,
      presentDays,
      absentDays,
      rate: expectedDays > 0 ? Math.round((absentDays / expectedDays) * 1000) / 1000 : 0,
      activeEmployees
    }
  }

  database.closeDatabase()
  return { first, second, third, fourth, payslip, todayKey, yesterdayKey, monthStartKey, expected, scaleRows: bulkRows.length }
}

function openReadOnlyDatabase() {
  const { DatabaseSync } = require("node:sqlite")
  return new DatabaseSync(path.join(dataDir, "hozor_ghiab.db"), { readOnly: true })
}

function readAttendanceState(seed, employeeId) {
  const db = openReadOnlyDatabase()
  try {
    const row = db
      .prepare(
        `SELECT id, record_date, punch_in_at, punch_out_at, status, break_minutes, net_minutes
         FROM attendance_records
         WHERE employee_id = ? AND record_date = ?
         ORDER BY punch_in_at DESC
         LIMIT 1`
      )
      .get(employeeId, seed.todayKey) ?? null
    if (!row) return null
    const breakLogs = db
      .prepare("SELECT COUNT(*) AS n FROM break_logs WHERE attendance_id = ?")
      .get(row.id)
    const openBreakLogs = db
      .prepare("SELECT COUNT(*) AS n FROM break_logs WHERE attendance_id = ? AND break_end_at IS NULL")
      .get(row.id)
    return {
      ...row,
      breakLogCount: Number(breakLogs?.n ?? 0),
      openBreakLogCount: Number(openBreakLogs?.n ?? 0)
    }
  } finally {
    db.close()
  }
}

function readOpenShift(seed) {
  return readAttendanceState(seed, seed.third.id)
}

function readPayslipExpectation(seed) {
  const db = openReadOnlyDatabase()
  try {
    const row = db
      .prepare(
        `SELECT id, number, period_start, period_end, base_salary_minor, net_amount_minor,
                overtime_minutes, overtime_amount_minor
         FROM payslips WHERE number = ?`
      )
      .get(seed.payslip.number)
    if (!row) throw new Error(`payslip ${seed.payslip.number} is missing from the smoke database`)
    return {
      id: String(row.id),
      number: String(row.number),
      periodStart: String(row.period_start),
      periodEnd: String(row.period_end),
      baseMinor: Number(row.base_salary_minor),
      netMinor: Number(row.net_amount_minor),
      overtimeMinutes: Number(row.overtime_minutes),
      overtimeMinor: Number(row.overtime_amount_minor)
    }
  } finally {
    db.close()
  }
}

async function main() {
  fs.rmSync(path.join(root, ".smoke-tmp"), { recursive: true, force: true })
  const seed = seedDatabase()
  log(`seeded throwaway database in ${path.relative(root, dataDir)}`)
  console.log(`  PASS  database seed — 4 employees, 2 completed yesterday, 1 open break (SM-4), 1 idle employee, 1 payslip (${seed.payslip.number})`)
  if (seed.scaleRows !== 33_010) fail("attendance scale", `unpaged year read returned ${seed.scaleRows} rows`)
  pass("attendance scale", "33,010-row unpaged list returned without a SQL variable-limit failure")

  await assertPortFree(cdpPort, "CDP")

  if (packaged) {
    const executable = findPackagedExecutable()
    startProcess(
      "app",
      executable,
      [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${dataDir}`],
      {
        shell: false,
        env: { APPDATA: path.join(dataDir, "appdata"), SMOKE_PRINT_TRACE: printTraceFile }
      }
    )
    pass("packaged build", "release/win-unpacked")
  } else {
    prebundleViteDependencies()
    pass("vite dependency cache", "pre-bundled with the current lockfile before launch")

    startProcess("vite", "npx", ["vite", "--host", "127.0.0.1", "--port", String(vitePort), "--strictPort"])
    await waitFor(async () => (await request(`http://127.0.0.1:${vitePort}/`)).status === 200, "vite dev server")
    await warmDevServer()
    pass("vite dev server", `http://127.0.0.1:${vitePort} (entry module pre-compiled)`)

    startProcess("electron", "npx", ["electron", ".", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${dataDir}`], {
      env: { VITE_DEV_SERVER_URL: `http://127.0.0.1:${vitePort}/`, SMOKE_PRINT_TRACE: printTraceFile }
    })
  }

  const client = await connectToPage()
  const expectedOrigin = packaged ? "app.asar" : `:${vitePort}`
  let locationHref = ""
  const attached = await waitFor(
    async () => {
      locationHref = String(await evaluate(client, "location.href"))
      return locationHref.includes(expectedOrigin) ? locationHref : null
    },
    `renderer url containing ${expectedOrigin}`,
    20_000
  ).catch(() => null)
  if (!attached) {
    fail(packaged ? "packaged window" : "electron window", `attached to an unexpected window: ${locationHref || "unknown"}`)
  }
  pass(packaged ? "packaged window" : "electron window", "renderer attached over CDP")

  try {
    const boot = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        let origin = performance.timeOrigin
        let stable = 0
        for (let i = 0; i < 240; i += 1) {
          await sleep(250)
          if (performance.timeOrigin !== origin) {
            origin = performance.timeOrigin
            stable = 0
            continue
          }
          const text = document.body.innerText
          const painted = document.readyState === "complete" &&
            text.trim().length > 20 &&
            !/(جارٍ تحميل|در حال بارگذاری|Loading)/i.test(text)
          stable = painted ? stable + 1 : 0
          if (stable >= 4) return { origin, stable }
        }
        return { origin, stable }
      })()`
    )
    if (!boot || boot.stable < 4) fail("app boot", "window never rendered a stable document")
    pass("app boot", "kiosk/login screen rendered from a stable document")

    if (packaged) {
      const production = await evaluate(
        client,
        `({
          protocol: location.protocol,
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? null,
          assets: [...document.querySelectorAll("script[src], link[rel=stylesheet]")].map(node =>
            new URL(node.getAttribute("src") || node.getAttribute("href"), location.href).href)
        })`
      )
      if (production.protocol !== "file:") {
        fail("packaged renderer", `expected a file:// document but loaded ${production.protocol}`)
      }
      if (
        !production.csp ||
        !/default-src 'self'/.test(production.csp) ||
        !/script-src 'self'/.test(production.csp) ||
        !/object-src 'none'/.test(production.csp)
      ) {
        fail("content security policy", `strict CSP meta missing (${production.csp ?? "none"})`)
      }
      if (production.assets.length === 0 || production.assets.some(asset => !asset.startsWith("file:"))) {
        fail("packaged renderer", `assets did not resolve inside the package: ${production.assets.slice(0, 3).join(", ")}`)
      }
      pass("packaged renderer", `file:// entry with ${production.assets.length} relative assets`)
      pass("content security policy", "strict CSP meta present and assets load from the package")
    }

    const kiosk = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const text = () => document.body.innerText
        const card = () => [...document.querySelectorAll("button")].find(node => (node.textContent || "").includes("SM-3"))
        if (!card()) {
          const nav = [...document.querySelectorAll("button, a")].find(node =>
            /تسجيل الحضور اليومي|ثبت حضور روزانه|Daily attendance/i.test((node.textContent || "").trim())
          )
          if (nav) {
            nav.click()
            await sleep(1500)
          }
        }
        const employee = card()
        if (!employee) return { error: "no-employee-card", text: text().slice(0, 200) }
        employee.click()
        await sleep(1500)
        const startLabels = ["تسجيل دخول", "شروع شیفت", "Start shift"]
        const punchIn = [...document.querySelectorAll("button")].find(
          node => startLabels.includes((node.textContent || "").trim()) && !node.disabled
        )
        if (!punchIn) return { error: "no-punch-in", text: text().slice(0, 300) }
        punchIn.click()
        let afterIn = ""
        for (let i = 0; i < 40; i += 1) {
          await sleep(250)
          afterIn = text()
          if (/(على رأس العمل|در حال کار|Working)/i.test(afterIn)) break
        }
        const breakLabels = ["بدء استراحة", "شروع استراحت", "Start break"]
        const startBreak = [...document.querySelectorAll("button")].find(
          node => breakLabels.includes((node.textContent || "").trim()) && !node.disabled
        )
        if (!startBreak) return { error: "no-start-break", punchedIn: true, text: text().slice(0, 300) }
        startBreak.click()
        let afterBreak = ""
        for (let i = 0; i < 40; i += 1) {
          await sleep(250)
          afterBreak = text()
          if (/(في استراحة|در استراحت|در حال استراحت|On break)/i.test(afterBreak)) break
        }
        return {
          punchedIn: /(على رأس العمل|در حال کار|Working)/i.test(afterIn),
          onBreak: /(في استراحة|در استراحت|در حال استراحت|On break)/i.test(afterBreak),
          afterIn: afterIn.slice(0, 300)
        }
      })()`
    )
    if (kiosk?.error) fail("kiosk punch in", `${kiosk.error} :: ${kiosk.text ?? ""}`)
    if (!kiosk.punchedIn) fail("kiosk punch in", "no working/break state after punch")
    if (!kiosk.onBreak) fail("kiosk punch in", "SM-3 did not enter the on-break state")

    const persistedShift = readOpenShift(seed)
    if (!persistedShift) {
      const probe = openReadOnlyDatabase()
      let dump
      try {
        dump = probe.prepare("SELECT employee_id, record_date, punch_in_at, punch_out_at, status FROM attendance_records").all()
      } finally {
        probe.close()
      }
      fail(
        "kiosk punch in",
        `no attendance row for SM-3 :: afterIn=${kiosk.afterIn} :: rows=${JSON.stringify(dump)}`
      )
    }
    if (
      persistedShift.punch_in_at === null ||
      persistedShift.punch_in_at === undefined ||
      persistedShift.punch_out_at !== null ||
      persistedShift.status !== "on_break" ||
      persistedShift.openBreakLogCount !== 1
    ) {
      fail("kiosk punch in", `database row is not an open on-break shift: ${JSON.stringify(persistedShift)}`)
    }
    pass(
      "kiosk punch in",
      `SM-3 shift persisted on ${persistedShift.record_date} with an open break log`
    )

    const breakCycle = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const text = () => document.body.innerText
        const card = [...document.querySelectorAll("button")].find(node => (node.textContent || "").includes("SM-4"))
        if (!card) return { error: "no-sm4-card", text: text().slice(0, 300) }
        card.click()
        await sleep(1200)
        const metric = id => {
          const node = document.querySelector('[data-testid="' + id + '"]')
          return node ? Number(node.getAttribute("data-minutes")) : null
        }
        const before = { breakMinutes: metric("kiosk-break"), netMinutes: metric("kiosk-net") }
        const endLabels = ["إنهاء الاستراحة", "پایان استراحت", "End break"]
        const endBreak = [...document.querySelectorAll("button")].find(
          node => endLabels.includes((node.textContent || "").trim()) && !node.disabled
        )
        if (!endBreak) return { error: "no-end-break", before, text: text().slice(0, 300) }
        endBreak.click()
        let afterEndText = ""
        for (let i = 0; i < 40; i += 1) {
          await sleep(250)
          afterEndText = text()
          if (/(على رأس العمل|در حال کار|Working)/i.test(afterEndText)) break
        }
        const afterEnd = { breakMinutes: metric("kiosk-break"), netMinutes: metric("kiosk-net") }
        const finishLabels = ["تسجيل خروج", "پایان شیفت", "Finish shift"]
        const finish = [...document.querySelectorAll("button")].find(
          node => finishLabels.includes((node.textContent || "").trim()) && !node.disabled
        )
        if (!finish) return { error: "no-finish-shift", before, afterEnd, text: text().slice(0, 300) }
        finish.click()
        await sleep(1200)
        return { before, afterEnd, finished: /(انتهى الدوام|پایان یافت|Shift finished)/i.test(text()) }
      })()`
    )
    if (breakCycle?.error) fail("kiosk break cycle", `${breakCycle.error} :: ${breakCycle.text ?? ""}`)
    if (breakCycle.before.breakMinutes !== 30 || breakCycle.before.netMinutes !== 10) {
      fail(
        "kiosk live break",
        `SM-4 seeded 40 minutes with a 30-minute running break showed break=${breakCycle.before.breakMinutes} net=${breakCycle.before.netMinutes}`
      )
    }
    if (breakCycle.afterEnd.breakMinutes !== 30 || breakCycle.afterEnd.netMinutes !== 10) {
      fail(
        "kiosk live break",
        `after ending the break SM-4 showed break=${breakCycle.afterEnd.breakMinutes} net=${breakCycle.afterEnd.netMinutes}`
      )
    }
    const sm4 = readAttendanceState(seed, seed.fourth.id)
    if (!sm4 || sm4.status !== "completed" || Number(sm4.break_minutes) !== 30 || Number(sm4.net_minutes) !== 10) {
      fail("kiosk break cycle", `SM-4 database row after punch-out: ${JSON.stringify(sm4)}`)
    }
    pass("kiosk live break", "40-minute shift minus a 30-minute running break = 30 break / 10 net minutes, not 0 or 60")
    pass("kiosk break cycle", "SM-4 ended the break and punched out with 30 break / 10 net minutes persisted")
    const login = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const setValue = (element, value) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
          setter.call(element, value)
          element.dispatchEvent(new Event("input", { bubbles: true }))
        }
        const text = () => document.body.innerText
        let adminButton = null
        for (let i = 0; i < 60 && !document.querySelector('input[type="password"]'); i += 1) {
          adminButton = [...document.querySelectorAll("button")].find(node =>
            /ورود مدیر|تسجيل دخول الإدارة|Admin login/i.test((node.textContent || "").trim())
          )
          if (adminButton) break
          await sleep(250)
        }
        if (adminButton) {
          adminButton.click()
          await sleep(1000)
        }
        const input = document.querySelector('input[type="password"]')
        if (!input) {
          return "no-password-input: dialogs=" + document.querySelectorAll('[role="dialog"]').length +
            " inputs=" + document.querySelectorAll("input").length +
            " btn=" + Boolean(adminButton) + " :: " + text().slice(0, 300)
        }
        setValue(input, ${JSON.stringify(PASSWORD)})
        input.closest("form").requestSubmit()
        for (let i = 0; i < 60; i += 1) {
          await sleep(250)
          if (text().includes("خروج از حساب") || text().includes("تسجيل الخروج")) return "ok"
        }
        return "timeout"
      })()`
    )
    if (login !== "ok") fail("admin login", String(login))
    pass("admin login", "admin dashboard opened")

    const originAfterLogin = await evaluate(client, `performance.timeOrigin`)
    if (originAfterLogin !== boot.origin) {
      fail("renderer stability", "page reloaded while signing in (dependency optimization)")
    }
    pass("renderer stability", "no page reload between boot and the admin session")

    const version = await evaluate(client, `window.api.app.info().then(response => response.data?.version ?? null)`)
    if (!version) fail("app info", "version missing")
    pass("app info bridge", `version ${version}`)

    const dashboard = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const panel = [...document.querySelectorAll("button, a")].find(node =>
          /لوحة المؤشرات|داشبورد تحلیلی|Overview|Admin dashboard|Dashboard/i.test((node.textContent || "").trim())
        )
        if (panel) {
          panel.click()
          await sleep(3000)
        }
        const text = document.body.innerText
        return {
          hasCostPanel: /تكلفة الرواتب حسب القسم|هزینه حقوق به تفکیک دپارتمان|Payroll cost by department/.test(text),
          hasOvertimePanel: /اتجاه العمل الإضافي|روند اضافه‌کار|Overtime trend/.test(text),
          hasAbsencePanel: /نسبة الغياب|نرخ غیبت|Absence rate/.test(text),
          hasDepartment: /Operations|Sales/.test(text),
          absenceSample: text.split("\\n").filter(line => line.includes("%")).slice(0, 3).join(" | "),
          hasAbsencePercent: text.includes("%"),
          showsEmptyState: /لا توجد بيانات مسجلة|هنوز اطلاعاتی|No data recorded/i.test(text)
        }
      })()`
    )
    const missingPanels = [
      dashboard.hasCostPanel ? null : "department costs",
      dashboard.hasOvertimePanel ? null : "overtime trend",
      dashboard.hasAbsencePanel ? null : "absence rate"
    ].filter(Boolean)
    if (missingPanels.length > 0) fail("dashboard analytics", `missing panels: ${missingPanels.join(", ")}`)
    if (!dashboard.hasDepartment) fail("dashboard analytics", "department cost rows are empty")
    const hasFinishedAbsenceDays = seed.expected.absence.expectedDays > 0
    if (hasFinishedAbsenceDays && !dashboard.hasAbsencePercent) {
      fail("dashboard analytics", "absence rate percentage not rendered")
    }
    if (hasFinishedAbsenceDays && dashboard.showsEmptyState) {
      fail("dashboard analytics", "panels fell back to the empty state with data present")
    }
    pass("dashboard analytics", `department costs, overtime trend and absence rate rendered (${dashboard.absenceSample || "no finished days yet"})`)

    const modalA11y = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const employeesTab = [...document.querySelectorAll('[role="tab"]')].find(node =>
          /الموظفون|کارمندان|Employees/i.test((node.textContent || "").trim())
        )
        if (!employeesTab) return { error: "no-employees-tab" }
        employeesTab.click()
        await sleep(1200)
        const addButton = [...document.querySelectorAll("button")].find(node =>
          /إضافة موظف|افزودن کارمند|Add employee/i.test((node.textContent || "").trim())
        )
        if (!addButton) return { error: "no-add-button" }
        addButton.click()
        await sleep(700)
        const dialog = document.querySelector('[role="dialog"][aria-labelledby="employee-form-title"]')
        if (!dialog) return { error: "no-employee-dialog" }
        const activeInitially = dialog.contains(document.activeElement)
        const setValue = (element, value) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
          setter.call(element, value)
          element.dispatchEvent(new Event("input", { bubbles: true }))
        }
        setValue(dialog.querySelector("#employee-name"), "Smoke duplicate")
        setValue(dialog.querySelector("#employee-code"), "SM-1")
        dialog.querySelector("form").requestSubmit()
        let alertText = null
        for (let i = 0; i < 40; i += 1) {
          await sleep(200)
          const alert = dialog.querySelector('[role="alert"]')
          if (alert) {
            alertText = (alert.textContent || "").trim()
            break
          }
        }
        const focusables = [...dialog.querySelectorAll("a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])")]
          .filter(element => element.getClientRects().length > 0)
        if (focusables.length > 0) {
          const last = focusables[focusables.length - 1]
          last.focus()
          last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))
        }
        const trapped = dialog.contains(document.activeElement)
        const cancel = [...dialog.querySelectorAll("button")].find(node =>
          /إلغاء|لغو|Cancel/i.test((node.textContent || "").trim())
        )
        if (cancel) cancel.click()
        await sleep(300)
        const overview = [...document.querySelectorAll('[role="tab"]')].find(node =>
          /لوحة المؤشرات|داشبورد تحلیلی|Overview/i.test((node.textContent || "").trim())
        )
        if (overview) overview.click()
        await sleep(600)
        return { activeInitially, alertText, trapped }
      })()`
    )
    if (modalA11y?.error) fail("modal accessibility", modalA11y.error)
    if (!modalA11y.activeInitially) fail("modal accessibility", "focus did not move into the employee dialog")
    if (!modalA11y.trapped) fail("modal accessibility", "Tab escaped the employee dialog")
    if (!modalA11y.alertText || !/مستخدم|استفاده|already|duplicate|in use/i.test(modalA11y.alertText)) {
      fail("modal accessibility", `inline save error was not visible: ${JSON.stringify(modalA11y.alertText)}`)
    }
    pass("modal accessibility", `focus entered and stayed in the dialog; inline error: ${modalA11y.alertText.slice(0, 80)}`)

    const reports = await evaluate(
      client,
      `(() => {
        const byId = id => document.querySelector('[data-testid="' + id + '"]')
        const attr = (element, name) => Number(element?.getAttribute(name))
        const departments = [...(byId("department-costs")?.querySelectorAll("[data-department]") ?? [])].map(node => ({
          department: node.getAttribute("data-department"),
          netAmountMinor: attr(node, "data-amount-minor"),
          overtimeMinutes: attr(node, "data-overtime-minutes")
        }))
        const absencePanel = byId("absence-rate")
        const hasAbsenceRate = Boolean(absencePanel?.querySelector("[data-rate]"))
        return {
          departments,
          hasAbsenceRate,
          totalNetMinor: attr(byId("department-costs-total"), "data-amount-minor"),
          overtimeTotalMinutes: attr(byId("overtime-total"), "data-minutes"),
          overtimeTotalAmountMinor: attr(byId("overtime-total"), "data-amount-minor"),
          overtimeMonths: [...(byId("overtime-trend")?.querySelectorAll("[data-month]") ?? [])].map(node => ({
            month: node.getAttribute("data-month"),
            minutes: attr(node, "data-minutes"),
            amountMinor: attr(node, "data-amount-minor")
          })),
          absence: hasAbsenceRate ? {
            rate: attr(absencePanel?.querySelector("[data-rate]"), "data-rate"),
            expectedDays: attr(absencePanel?.querySelector("[data-expected-days]"), "data-expected-days"),
            presentDays: attr(absencePanel?.querySelector("[data-present-days]"), "data-present-days"),
            absentDays: attr(absencePanel?.querySelector("[data-absent-days]"), "data-absent-days"),
            workingDays: attr(absencePanel?.querySelector("[data-working-days]"), "data-working-days"),
            activeEmployees: attr(absencePanel?.querySelector("[data-active-employees]"), "data-active-employees")
          } : null
        }
      })()`
    )

    const shownDepartments = reports.departments
      .map(row => `${row.department}:${row.netAmountMinor}:${row.overtimeMinutes}`)
      .join("|")
    const expectedDepartments = seed.expected.departments
      .map(row => `${row.department}:${row.netAmountMinor}:${row.overtimeMinutes}`)
      .join("|")
    const rowTotal = reports.departments.reduce((total, row) => total + row.netAmountMinor, 0)
    if (shownDepartments !== expectedDepartments) {
      fail("department cost report", `rendered [${shownDepartments}] but SQL says [${expectedDepartments}]`)
    }
    if (reports.totalNetMinor !== seed.expected.totalNetMinor || rowTotal !== seed.expected.totalNetMinor) {
      fail(
        "department cost report",
        `total ${reports.totalNetMinor} vs rows ${rowTotal} vs SQL ${seed.expected.totalNetMinor}`
      )
    }
    if (reports.totalNetMinor <= 0) fail("department cost report", "total cost is zero for seeded payroll")
    pass(
      "department cost report",
      `${reports.departments.length} departments, total ${reports.totalNetMinor} minor units equals the SQL sum`
    )

    if (
      reports.overtimeTotalMinutes !== seed.expected.totalOvertimeMinutes ||
      reports.overtimeTotalAmountMinor !== seed.expected.totalOvertimeAmountMinor
    ) {
      fail(
        "overtime report",
        `range total ${reports.overtimeTotalMinutes} min / ${reports.overtimeTotalAmountMinor} vs SQL ${seed.expected.totalOvertimeMinutes} min / ${seed.expected.totalOvertimeAmountMinor}`
      )
    }
    const renderedMonths = new Map(reports.overtimeMonths.map(point => [point.month, point]))
    for (const point of seed.expected.overtimeMonths) {
      const shown = renderedMonths.get(point.month)
      if (!shown || shown.minutes !== point.minutes || shown.amountMinor !== point.amountMinor) {
        fail(
          "overtime report",
          `${point.month}: rendered ${shown?.minutes ?? "missing"} min / ${shown?.amountMinor ?? "-"} vs SQL ${point.minutes} min / ${point.amountMinor}`
        )
      }
    }
    const overtimeMonths = seed.expected.overtimeMonths.filter(point => point.minutes > 0).length
    if (overtimeMonths < 2 || reports.overtimeTotalMinutes <= 0) {
      fail("overtime report", `expected a non-zero multi-month overtime series, got ${overtimeMonths} months`)
    }
    pass(
      "overtime report",
      `${overtimeMonths} non-zero months, ${reports.overtimeTotalMinutes} minutes equals the SQL series`
    )

    const absence = reports.absence
    const expectedAbsence = seed.expected.absence
    if (expectedAbsence.expectedDays > 0) {
      if (!absence) fail("absence rate report", "absence panel rendered no data despite finished working days")
      if (
        absence.workingDays !== expectedAbsence.workingDays ||
        absence.activeEmployees !== expectedAbsence.activeEmployees ||
        absence.expectedDays !== expectedAbsence.expectedDays ||
        absence.presentDays !== expectedAbsence.presentDays ||
        absence.absentDays !== expectedAbsence.absentDays ||
        absence.rate !== expectedAbsence.rate
      ) {
        fail("absence rate report", `rendered ${JSON.stringify(absence)} but SQL/formula gives ${JSON.stringify(expectedAbsence)}`)
      }
      if (absence.rate <= 0 || absence.absentDays <= 0) {
        fail("absence rate report", "seeded month should show a non-zero absence rate")
      }
      pass(
        "absence rate report",
        `${absence.absentDays}/${absence.expectedDays} absent days = ${absence.rate} across ${absence.activeEmployees} active employees`
      )
    } else {
      pass("absence rate report", "no finished days in the current month yet; the panel correctly shows no data")
    }

    const correction = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const text = () => document.body.innerText
        const nav = [...document.querySelectorAll("button, a")].find(node =>
          /حضور و گزارش|الدوام والتقارير|Attendance/i.test((node.textContent || "").trim())
        )
        if (!nav) return { error: "no-attendance-nav", text: text().slice(0, 300) }
        nav.click()
        await sleep(2500)
        const row = [...document.querySelectorAll("tbody tr")].find(node => (node.innerText || "").includes("ريم"))
        if (!row) return { error: "no-sm3-row", text: text().slice(0, 500) }
        const correct = [...row.querySelectorAll("button")].find(node =>
          /(تصحيح|اصلاح|Correct)/i.test((node.textContent || "").trim())
        )
        if (!correct) return { error: "no-correct-button", text: row.innerText.slice(0, 300) }
        correct.click()
        await sleep(800)
        const dialog = [...document.querySelectorAll('[role="dialog"]')].find(node =>
          /(تصحيح|اصلاح|Correct)/i.test(node.innerText || "")
        )
        if (!dialog) return { error: "no-correction-dialog", text: text().slice(0, 500) }
        const form = dialog.querySelector("form")
        if (!form) return { error: "no-correction-form" }
        form.requestSubmit()
        for (let i = 0; i < 40; i += 1) {
          await sleep(250)
          if (!document.querySelector('[role="dialog"]')) return { saved: true }
        }
        return { error: "dialog-remained-open", text: text().slice(0, 500) }
      })()`
    )
    if (correction?.error) fail("attendance correction", `${correction.error} :: ${correction.text ?? ""}`)
    if (!correction.saved) fail("attendance correction", "saving an unchanged correction did not complete")
    const correctedShift = readOpenShift(seed)
    if (
      !correctedShift ||
      correctedShift.punch_out_at !== null ||
      correctedShift.status !== "on_break" ||
      correctedShift.breakLogCount !== 1 ||
      correctedShift.openBreakLogCount !== 1
    ) {
      fail("attendance correction", `saving an unchanged form lost the running break: ${JSON.stringify(correctedShift)}`)
    }
    pass("attendance correction", "SM-3 correction saved while on break kept status=on_break and its break log")

    const payslip = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const waitFor = async (finder, timeoutMs = 10000) => {
          const deadline = Date.now() + timeoutMs
          while (Date.now() < deadline) {
            const found = finder()
            if (found) return found
            await sleep(250)
          }
          return null
        }
        if (performance.timeOrigin !== ${boot.origin}) {
          return { error: "renderer-reloaded", text: "document replaced mid-scenario; the admin session was lost" }
        }
        const dashboardNav = [...document.querySelectorAll("button, a")].find(node =>
          /لوحة المؤشرات|داشبورد تحلیلی|Overview|Admin dashboard|Dashboard/i.test((node.textContent || "").trim())
        )
        if (dashboardNav) {
          dashboardNav.click()
          await sleep(2000)
        }
        const panel = await waitFor(() => document.querySelector('[data-testid="payroll-cost-trend"]'))
        if (!panel) return { error: "no-dashboard-panel", text: document.body.innerText.slice(0, 300) }
        const viewAll = [...panel.querySelectorAll("button, a")].find(node =>
          /عرض الكل|مشاهده همه|View all/i.test((node.textContent || "").trim())
        )
        if (!viewAll) return { error: "no-payroll-link", text: panel.innerText.slice(0, 200) }
        viewAll.click()
        const preview = await waitFor(() => [...document.querySelectorAll("button")].find(node => {
          const label = (node.getAttribute("title") || "") + (node.getAttribute("aria-label") || "")
          if (!/(معاينة|پیش‌نمایش|Preview)/i.test(label)) return false
          let card = node.parentElement
          for (let depth = 0; depth < 4 && card; depth += 1, card = card.parentElement) {
            if ((card.textContent || "").includes(${JSON.stringify(seed.payslip.number)})) return true
          }
          return false
        }))
        if (!preview) return { error: "no-payslip-row", text: document.body.innerText.slice(0, 300) }
        preview.click()
        const dialog = await waitFor(() => document.querySelector('[data-testid="payslip-preview"]'))
        if (!dialog) return { error: "no-preview-dialog", text: document.body.innerText.slice(0, 300) }
        const attr = name => dialog.getAttribute("data-" + name)
        const printButton = [...dialog.querySelectorAll("button")].find(node =>
          /(طباعة|چاپ|Print)/i.test((node.textContent || "").trim())
        )
        return {
          fromDashboard: Boolean(panel && viewAll),
          dialogOpen: true,
          dialogText: dialog.innerText,
          attrs: {
            id: attr("payslip-id"),
            number: attr("payslip-number"),
            periodStart: attr("period-start"),
            periodEnd: attr("period-end"),
            baseMinor: Number(attr("base-minor")),
            netMinor: Number(attr("net-minor")),
            overtimeMinutes: Number(attr("overtime-minutes")),
            overtimeMinor: Number(attr("overtime-minor"))
          },
          printButtonEnabled: Boolean(printButton && !printButton.disabled)
        }
      })()`
    )
    if (payslip?.error) fail("payslip preview", `${payslip.error} :: ${payslip.text ?? ""}`)
    if (!payslip.fromDashboard) fail("payslip preview", "payroll was not opened from the dashboard panel")
    if (!payslip.dialogOpen) fail("payslip preview", "preview dialog did not open")
    if (!payslip.printButtonEnabled) fail("payslip preview", "print button missing or disabled")
    if (!String(payslip.dialogText || "").includes(seed.payslip.number)) {
      fail("payslip print content", `preview does not contain ${seed.payslip.number}: ${String(payslip.dialogText || "").slice(0, 300)}`)
    }
    if (!String(payslip.dialogText || "").includes(seed.second.fullName)) {
      fail("payslip print content", `preview does not contain ${seed.second.fullName}`)
    }

    const expectedSlip = readPayslipExpectation(seed)
    const slipFields = ["id", "number", "periodStart", "periodEnd", "baseMinor", "netMinor", "overtimeMinutes", "overtimeMinor"]
    for (const field of slipFields) {
      if (payslip.attrs[field] !== expectedSlip[field]) {
        fail(
          "payslip preview",
          `${field}: dialog shows ${JSON.stringify(payslip.attrs[field])} but the SQL payslip says ${JSON.stringify(expectedSlip[field])}`
        )
      }
    }
    pass(
      "payslip preview",
      `${expectedSlip.number} ${expectedSlip.periodStart} -> ${expectedSlip.periodEnd} net ${expectedSlip.netMinor} equals the SQL payslip`
    )
    pass("payslip print content", `preview contains ${seed.payslip.number} and ${seed.second.fullName}; the print receipt is checked separately`)

    const printAction = await evaluate(
      client,
      `(() => {
        const dialog = document.querySelector('[data-testid="payslip-preview"]')
        if (!dialog) return { clicked: false, reason: "no-dialog" }
        const button = [...dialog.querySelectorAll("button")].find(node =>
          /(طباعة|چاپ|Print)/i.test((node.textContent || "").trim())
        )
        if (!button) return { clicked: false, reason: "no-print-button" }
        button.click()
        return { clicked: true }
      })()`
    )
    if (!printAction?.clicked) fail("print request", `print button could not be clicked (${printAction?.reason ?? "unknown"})`)

    const receipt = await waitFor(
      () => {
        if (!fs.existsSync(printTraceFile)) return null
        try {
          return JSON.parse(fs.readFileSync(printTraceFile, "utf8"))
        } catch {
          return null
        }
      },
      "print receipt from the main process",
      20_000
    )
    if (receipt.payslipId !== expectedSlip.id || receipt.payslipNumber !== expectedSlip.number) {
      fail("print request", `main received ${JSON.stringify(receipt)} but expected ${expectedSlip.number}`)
    }
    if (receipt.success !== true || !(receipt.bytes > 1000)) {
      fail("print request", `handler did not produce a printable document: ${JSON.stringify(receipt)}`)
    }
    const printPdfPath = `${printTraceFile}.pdf`
    if (!fs.existsSync(printPdfPath) || fs.statSync(printPdfPath).size !== receipt.bytes) {
      fail("print request", "the PDF bytes recorded by the handler are missing on disk")
    }
    pass(
      "print request",
      `main handler received print:payslip for ${receipt.payslipNumber} and produced ${receipt.bytes} bytes`
    )

    await sleep(1200)
    const printFeedback = await evaluate(
      client,
      `(() => {
        const dialog = document.querySelector('[data-testid="payslip-preview"]')
        const errorBanner = [...document.querySelectorAll('[role="status"]')].some(node =>
          /خطأ|خطا|error|failed|تعذر|ناموفق/i.test(node.innerText || "")
        )
        return { dialogOpen: Boolean(dialog), errorBanner }
      })()`
    )
    if (!printFeedback.dialogOpen) fail("print response", "preview dialog closed unexpectedly after printing")
    if (printFeedback.errorBanner) fail("print response", "renderer surfaced an error after the print request")
    pass("print response", "renderer kept the preview open with no error feedback")
    const report = await evaluate(
      client,
      `(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        const back = [...document.querySelectorAll("button, a")].find(node =>
          /لوحة المؤشرات|داشبورد تحلیلی|Overview|Admin dashboard|Dashboard/i.test((node.textContent || "").trim())
        )
        if (back) {
          back.click()
          await sleep(1800)
        }
        const nav = [...document.querySelectorAll("button, a")].find(node =>
          /حضور و گزارش|الدوام والتقارير|Attendance/i.test((node.textContent || "").trim())
        )
        if (!nav) return { error: "no-reports-nav", text: document.body.innerText.slice(0, 300) }
        nav.click()
        await sleep(2500)
        const text = document.body.innerText
        const rows = [...document.querySelectorAll("tbody tr")]
        const rowText = rows.map(row => row.innerText.replace(/\\s+/g, " "))
        const sm4Row = rowText.find(row => row.includes("فاطمة")) ?? null
        const printSm4Row = [...document.querySelectorAll('.print-only-section tbody tr')].find(row =>
          (row.innerText || "").includes("فاطمة")
        )
        const printCells = printSm4Row
          ? [...printSm4Row.querySelectorAll("td")].map(cell => (cell.innerText || "").trim())
          : []
        return {
          hasEmployee: text.includes("SM-1") && text.includes("SM-2"),
          tableRows: rows.length,
          tableHasBothEmployees: rowText.some(row => row.includes("سمير")) && rowText.some(row => row.includes("هند")),
          completedRows: rowText.filter(row => row.includes("سمير") || row.includes("هند")).length,
          showsWorkedHours: rowText.some(row =>
            row.includes("8") && ["ساعة", "ساعت", "hours", "hour"].some(unit => row.includes(unit))
          ),
          sm4Row,
          printCells,
          summaryLine: text.match(/[^\\n]*(?:سجل|سجلات|records?|رکورد)[^\\n]*/i)?.[0] ?? null,
          text
        }
      })()`
    )
    if (report?.error) fail("attendance report", `${report.error} :: ${report.text ?? ""}`)
    if (!report.hasEmployee) fail("attendance report", "employees missing from the table")
    if (report.completedRows < 2 || !report.tableHasBothEmployees || !report.showsWorkedHours) {
      fail("attendance report", `${report.tableRows} table rows, completed=${report.completedRows}, summary=${report.summaryLine ?? "none"}`)
    }
    const sm4Cells = String(report.sm4Row || "").split(/\s+/)
    if (!report.sm4Row || !sm4Cells.includes("30") || !sm4Cells.includes("10")) {
      fail("attendance report", `SM-4 row must show 30 break / 10 net minutes: ${report.sm4Row ?? "missing"}`)
    }
    if (
      !report.printCells.includes("30") ||
      !report.printCells.some(cell => /^10(\s|$)/.test(String(cell).trim()))
    ) {
      fail("attendance print content", `print-only SM-4 row must contain a 30 break cell and a 10-minute net cell, got ${JSON.stringify(report.printCells)}`)
    }
    pass(
      "attendance report",
      `${report.tableRows} live rows, SM-4 row and print-only row both show 30 break / 10 net minutes (${report.summaryLine ?? "no summary"})`
    )

    const consoleErrors = client.consoleErrors.filter(message => !/Download the React DevTools/i.test(message))
    if (consoleErrors.length > 0) fail("renderer console", consoleErrors.slice(0, 3).join(" | "))
    pass("renderer console", "no errors or uncaught exceptions")
  } finally {
    client?.close()
  }
}

main()
  .then(() => {
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    console.log(`[smoke] PASSED in ${seconds}s (${results.length} checks)`)
  })
  .catch(error => {
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    console.error(`[smoke] FAILED after ${seconds}s: ${error.message}`)
    for (const { label, logFile } of children) {
      const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").slice(-15).join("\n") : ""
      console.error(`[smoke] --- ${label} log tail ---\n${tail}`)
    }
    process.exitCode = 1
  })
  .finally(async () => {
    stopChildren()
    const released = await waitForPortRelease(cdpPort)
    if (!released) log(`warning: CDP port ${cdpPort} is still in use after cleanup`)
    for (const target of [dataDir, path.join(root, ".smoke-tmp")]) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          fs.rmSync(target, { recursive: true, force: true })
          break
        } catch (error) {
          if (!["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code) || attempt === 11) {
            log(`warning: could not remove ${path.relative(root, target)} (${error.code || error.message})`)
            break
          }
          await sleep(500)
        }
      }
    }
  })
