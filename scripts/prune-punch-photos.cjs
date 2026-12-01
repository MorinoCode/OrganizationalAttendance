"use strict"

const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { initDatabase, closeDatabase, getDb } = require("../src/main/db/index.cjs")
const { pruneExpiredPhotos, RETENTION_DAYS } = require("../src/main/punchPhotos.cjs")

function parseArg(flag) {
  const index = process.argv.indexOf(flag)
  if (index === -1 || index + 1 >= process.argv.length) return null
  return process.argv[index + 1]
}

function defaultUserDataDir() {
  const explicit = parseArg("--user-data") || process.env.HOZOR_USER_DATA
  if (explicit) return path.resolve(explicit)

  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
  const candidates = ["Hozor Ghiab", "نظام الحضور والرواتب", "hozor-ghiab"]
  for (const name of candidates) {
    const dir = path.join(appData, name)
    if (fs.existsSync(path.join(dir, "hozor_ghiab.db"))) return dir
  }
  const legacyDir = path.join(appData, "Hozor Ghiab")
  if (fs.existsSync(legacyDir)) return legacyDir
  return path.join(appData, "hozor-ghiab")
}

function run() {
  const userDataPath = defaultUserDataDir()
  const retentionDays = Number(parseArg("--days")) || RETENTION_DAYS

  initDatabase(userDataPath)
  try {
    const result = pruneExpiredPhotos({ userDataPath, db: getDb(), retentionDays })
    console.log(
      `[punch-photos] pruned ${result.removedFiles} file(s), cleared ${result.removedDbRefs} record(s) older than ${retentionDays} days (cutoff ${result.cutoffDateKey})`
    )
  } finally {
    closeDatabase()
  }
}

run()
