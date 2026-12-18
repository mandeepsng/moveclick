// Small, synchronous JSON file helpers shared by the stores.
// Writes are atomic (temp file + rename), so a crash mid-write never leaves half a file.
// Files are readable by the current user only.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const DIR_MODE = 0o700
const FILE_MODE = 0o600

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
}

export type ReadResult = { kind: 'missing' } | { kind: 'ok'; value: unknown } | { kind: 'corrupt'; movedTo: string }

/**
 * Reads and parses a JSON file. A file that isn't valid JSON is renamed to
 * `<file>.corrupt-<time>` (kept for the user, never silently deleted) and reported as corrupt.
 */
export function readJson(file: string, now: () => number = Date.now): ReadResult {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    throw e
  }
  try {
    return { kind: 'ok', value: JSON.parse(text) as unknown }
  } catch {
    const movedTo = `${file}.corrupt-${now()}`
    renameSync(file, movedTo)
    return { kind: 'corrupt', movedTo }
  }
}

/** Writes JSON atomically with owner-only permissions. */
export function writeJson(file: string, value: unknown): void {
  ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: FILE_MODE })
    // writeFileSync's mode only applies when the file is created.
    chmodSync(tmp, FILE_MODE)
    renameSync(tmp, file)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

export function removeFile(file: string): void {
  rmSync(file, { force: true })
}

export function fileExists(file: string): boolean {
  return existsSync(file)
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
