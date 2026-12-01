import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const LOCALES = ["en", "fa", "ar"] as const

function flatten(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object") return []
  const keys: string[] = []
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === "object") keys.push(...flatten(child, next))
    else keys.push(next)
  }
  return keys
}

function readLocale(locale: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), "src/renderer/i18n/locales", `${locale}.json`), "utf8"))
}

function walk(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return walk(fullPath)
    return /\.(ts|tsx)$/.test(entry.name) ? [fullPath] : []
  })
}

function usedKeys(): Set<string> {
  const keys = new Set<string>()
  for (const file of walk(path.join(process.cwd(), "src/renderer"))) {
    const source = fs.readFileSync(file, "utf8")
    for (const match of source.matchAll(/\bt\(\s*["']([^"']+)["']/g)) {
      keys.add(match[1])
    }
  }
  return keys
}

describe("i18n locale parity", () => {
  it("keeps the same keys in every locale", () => {
    const keys = new Map(LOCALES.map(locale => [locale, new Set(flatten(readLocale(locale)))]))
    const english = [...(keys.get("en") ?? [])].sort()

    for (const locale of LOCALES) {
      expect([...keys.get(locale) ?? []].sort(), `${locale} key parity`).toEqual(english)
    }
  })

  it("defines every literal translation key used by the renderer", () => {
    const locales = new Map(LOCALES.map(locale => [locale, new Set(flatten(readLocale(locale))) ]))
    const missing: string[] = []
    for (const key of usedKeys()) {
      for (const locale of LOCALES) {
        if (!locales.get(locale)?.has(key)) missing.push(`${locale}:${key}`)
      }
    }
    expect(missing, `Missing translation keys: ${missing.join(", ")}`).toEqual([])
  })

  it("has attendance.absent in all three languages", () => {
    for (const locale of LOCALES) {
      const keys = new Set(flatten(readLocale(locale)))
      expect(keys.has("attendance.absent"), `${locale} attendance.absent`).toBe(true)
    }
  })
})
