"use strict"

const fs = require("node:fs")
const path = require("node:path")
const time = require("./lib/time.cjs")
const { appError } = require("./lib/errors.cjs")

const PHOTO_DIR_NAME = "punch-photos"
const RETENTION_DAYS = 60
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_PHOTO_BYTES = 512 * 1024
const DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i

const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
}

function photosRoot(userDataPath) {
  if (!userDataPath || userDataPath === ":memory:") return null
  return path.join(userDataPath, PHOTO_DIR_NAME)
}

function resolveSafePhotoPath(userDataPath, relativePath) {
  const root = photosRoot(userDataPath)
  if (!root || typeof relativePath !== "string") return null
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "")
  if (!normalized || normalized.includes("..")) return null
  const rootResolved = path.resolve(root)
  const fullPath = path.resolve(rootResolved, normalized)
  if (fullPath !== rootResolved && !fullPath.startsWith(`${rootResolved}${path.sep}`)) return null
  return fullPath
}

function extensionForMime(subtype) {
  const lower = String(subtype || "").toLowerCase()
  if (lower === "png") return "png"
  if (lower === "webp") return "webp"
  return "jpg"
}

function parsePhotoDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") throw appError("invalid_photo", "Photo payload must be a data URL.")
  const match = DATA_URL_RE.exec(dataUrl.trim())
  if (!match) throw appError("invalid_photo", "Unsupported photo format.")
  const buffer = Buffer.from(match[2], "base64")
  if (buffer.length === 0 || buffer.length > MAX_PHOTO_BYTES) {
    throw appError("invalid_photo", "Photo size is empty or exceeds the 512 KB limit.")
  }
  return { buffer, ext: extensionForMime(match[1]) }
}

function sanitizeSegment(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "photo"
}

function savePunchPhoto(userDataPath, { attendanceId, kind, recordDate, dataUrl }) {
  const root = photosRoot(userDataPath)
  if (!root) return null
  if (kind !== "in" && kind !== "out") throw appError("invalid_photo", "Photo kind must be 'in' or 'out'.")

  const { buffer, ext } = parsePhotoDataUrl(dataUrl)
  const monthFolder = /^\d{4}-\d{2}/.test(String(recordDate ?? ""))
    ? String(recordDate).slice(0, 7)
    : time.localDateKey().slice(0, 7)
  const fileName = `${sanitizeSegment(attendanceId)}_${kind}.${ext}`
  const relativePath = `${monthFolder}/${fileName}`
  const fullPath = resolveSafePhotoPath(userDataPath, relativePath)
  if (!fullPath) throw appError("invalid_photo", "Invalid photo storage path.")

  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, buffer)
  return relativePath
}

function readPunchPhotoDataUrl(userDataPath, relativePath) {
  const fullPath = resolveSafePhotoPath(userDataPath, relativePath)
  if (!fullPath || !fs.existsSync(fullPath)) return null
  try {
    const stat = fs.statSync(fullPath)
    if (!stat.isFile()) return null
    const ext = path.extname(fullPath).toLowerCase()
    const mime = MIME_BY_EXT[ext] || "image/jpeg"
    const content = fs.readFileSync(fullPath)
    return `data:${mime};base64,${content.toString("base64")}`
  } catch {
    return null
  }
}

function removeEmptyParentDir(rootDir, filePath) {
  const rootResolved = path.resolve(rootDir)
  let current = path.dirname(path.resolve(filePath))
  while (current !== rootResolved && current.startsWith(`${rootResolved}${path.sep}`)) {
    try {
      const entries = fs.readdirSync(current)
      if (entries.length > 0) break
      fs.rmdirSync(current)
      current = path.dirname(current)
    } catch {
      break
    }
  }
}

function deletePunchPhoto(userDataPath, relativePath) {
  const root = photosRoot(userDataPath)
  const fullPath = resolveSafePhotoPath(userDataPath, relativePath)
  if (!root || !fullPath || !fs.existsSync(fullPath)) return false
  try {
    fs.rmSync(fullPath, { force: true })
    removeEmptyParentDir(root, fullPath)
    return true
  } catch {
    return false
  }
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return []
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath))
    } else if (entry.isFile()) {
      files.push(fullPath)
    }
  }
  return files
}

function pruneEmptyDirs(dir, isRoot = true) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name), false)
  }
  if (!isRoot) {
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
    } catch {
    }
  }
}

function pruneExpiredPhotos({ userDataPath, db, retentionDays = RETENTION_DAYS, now = Date.now() } = {}) {
  const root = photosRoot(userDataPath)
  if (!root) return { removedDbRefs: 0, removedFiles: 0, cutoffDateKey: time.localDateKey(now) }

  const days = Math.max(1, Number(retentionDays) || RETENTION_DAYS)
  const cutoffMs = now - days * DAY_MS
  const cutoffDateKey = time.localDateKey(cutoffMs)

  let removedDbRefs = 0
  let removedFiles = 0

  if (db) {
    const expiredIn = db
      .prepare(`
        SELECT id, punch_in_photo FROM attendance_records
        WHERE punch_in_photo IS NOT NULL
          AND (
            (punch_in_at IS NOT NULL AND punch_in_at < ?)
            OR (punch_in_at IS NULL AND record_date < ?)
          )
      `)
      .all(cutoffMs, cutoffDateKey)

    const clearIn = db.prepare("UPDATE attendance_records SET punch_in_photo = NULL WHERE id = ?")
    for (const row of expiredIn) {
      if (deletePunchPhoto(userDataPath, row.punch_in_photo)) removedFiles += 1
      clearIn.run(row.id)
      removedDbRefs += 1
    }

    const expiredOut = db
      .prepare(`
        SELECT id, punch_out_photo FROM attendance_records
        WHERE punch_out_photo IS NOT NULL
          AND (
            (punch_out_at IS NOT NULL AND punch_out_at < ?)
            OR (punch_out_at IS NULL AND record_date < ?)
          )
      `)
      .all(cutoffMs, cutoffDateKey)

    const clearOut = db.prepare("UPDATE attendance_records SET punch_out_photo = NULL WHERE id = ?")
    for (const row of expiredOut) {
      if (deletePunchPhoto(userDataPath, row.punch_out_photo)) removedFiles += 1
      clearOut.run(row.id)
      removedDbRefs += 1
    }
  }

  for (const fullPath of walkFiles(root)) {
    try {
      const stat = fs.statSync(fullPath)
      if (stat.mtimeMs < cutoffMs) {
        fs.rmSync(fullPath, { force: true })
        removedFiles += 1
      }
    } catch {
    }
  }

  pruneEmptyDirs(root, true)
  return { removedDbRefs, removedFiles, cutoffDateKey }
}

module.exports = {
  PHOTO_DIR_NAME,
  RETENTION_DAYS,
  MAX_PHOTO_BYTES,
  photosRoot,
  resolveSafePhotoPath,
  savePunchPhoto,
  readPunchPhotoDataUrl,
  deletePunchPhoto,
  pruneExpiredPhotos
}
