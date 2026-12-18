// Task history in <userData>/history/.
//
//   history/index.json        summaries of every task (what the history list needs)
//   history/tasks/<id>.json   one full task: steps, results, small thumbnails
//
// One file per task keeps the list fast: a task with 40 thumbnails is ~0.7 MB, and the list
// never has to read it. If the index is lost or corrupt it is rebuilt from the task files.
// Text is passed through the secret redactor before it is written; keys never reach disk here.

import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentStatus, HistorySettings, StepRecord, TaskRecord, TaskSummary } from '../../shared/types'
import { redactSecrets } from '../providers/redact'
import { ensureDir, isRecord, readJson, removeFile, writeJson } from './files'

const FILE_VERSION = 1
export const HISTORY_DIR = 'history'
const INDEX_FILE = 'index.json'
const TASKS_DIR = 'tasks'

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const THUMBNAIL_PREFIX = 'data:image/jpeg;base64,'
/** A 320 px JPEG is ~16 KB as a data URL; anything far bigger isn't one of ours. */
export const MAX_THUMBNAIL_LENGTH = 256 * 1024
const TERMINAL: ReadonlySet<AgentStatus> = new Set(['completed', 'failed', 'stopped'])
export const INTERRUPTED_SUMMARY = 'MoveClick closed before this task finished.'

export function isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id)
}

export class HistoryStore {
  private readonly root: string
  private readonly tasksDir: string
  private readonly indexFile: string
  private index: TaskSummary[] = []

  constructor(dir: string) {
    this.root = join(dir, HISTORY_DIR)
    this.tasksDir = join(this.root, TASKS_DIR)
    this.indexFile = join(this.root, INDEX_FILE)
    this.loadIndex()
  }

  /** Newest first. */
  list(): TaskSummary[] {
    return structuredClone(this.index)
  }

  get(id: unknown): TaskRecord | undefined {
    if (!isValidTaskId(id)) return undefined
    const res = readJson(this.taskFile(id))
    if (res.kind === 'ok' && isRecord(res.value)) {
      const task = parseTask(res.value.task)
      if (task && task.id === id) return task
    }
    // Missing or unusable file: don't keep listing a task that can't be opened.
    this.dropFromIndex(id)
    return undefined
  }

  /**
   * Saves (or replaces) a task. Does nothing when history is turned off.
   * `secrets` are exact strings to redact, e.g. every saved API key.
   */
  save(task: TaskRecord, settings: HistorySettings, secrets: string[] = []): void {
    if (!settings.enabled) return
    if (!isValidTaskId(task.id)) throw new Error('Invalid task id.')
    const clean = cleanTask(task, settings.saveThumbnails, secrets)
    writeJson(this.taskFile(clean.id), { version: FILE_VERSION, task: clean })

    // Keep the newest (maxTasks - 1) others plus this one: the task just saved is never pruned.
    const others = this.index.filter((t) => t.id !== clean.id)
    const removed = others.splice(Math.max(settings.maxTasks, 1) - 1)
    const next = [...others, summarize(clean)]
    sortNewestFirst(next)
    for (const t of removed) removeFile(this.taskFile(t.id))
    this.writeIndex(next)
  }

  delete(id: unknown): boolean {
    if (!isValidTaskId(id) || !this.index.some((t) => t.id === id)) return false
    removeFile(this.taskFile(id))
    this.writeIndex(this.index.filter((t) => t.id !== id))
    return true
  }

  clear(): void {
    for (const t of this.index) removeFile(this.taskFile(t.id))
    for (const name of this.taskFileNames()) removeFile(join(this.tasksDir, name))
    this.writeIndex([])
  }

  /**
   * Call once at startup: tasks still marked running/paused were cut off when the app quit
   * or crashed. They are marked failed so the list doesn't show them as running forever.
   */
  recoverInterrupted(): number {
    let n = 0
    for (const summary of this.index) {
      if (TERMINAL.has(summary.status)) continue
      const task = this.get(summary.id)
      if (!task) continue
      task.status = 'failed'
      task.summary = INTERRUPTED_SUMMARY
      const last = task.steps.at(-1)
      task.endedAt = last ? last.startedAt + last.durationMs : task.startedAt
      writeJson(this.taskFile(task.id), { version: FILE_VERSION, task })
      Object.assign(summary, summarize(task))
      n++
    }
    if (n > 0) this.writeIndex(this.index)
    return n
  }

  // ---------------------------------------------------------------------------

  private loadIndex(): void {
    const res = readJson(this.indexFile)
    if (res.kind === 'ok' && isRecord(res.value) && Array.isArray(res.value.tasks)) {
      this.index = res.value.tasks.map(parseSummary).filter((t): t is TaskSummary => t !== null)
      sortNewestFirst(this.index)
      return
    }
    // Missing or corrupt index: rebuild it from whatever task files exist.
    const rebuilt: TaskSummary[] = []
    for (const name of this.taskFileNames()) {
      const r = readJson(join(this.tasksDir, name))
      const task = r.kind === 'ok' && isRecord(r.value) ? parseTask(r.value.task) : null
      if (task && `${task.id}.json` === name) rebuilt.push(summarize(task))
    }
    sortNewestFirst(rebuilt)
    this.index = rebuilt
    if (rebuilt.length > 0 || res.kind === 'corrupt') this.writeIndex(rebuilt)
  }

  private writeIndex(tasks: TaskSummary[]): void {
    ensureDir(this.tasksDir)
    writeJson(this.indexFile, { version: FILE_VERSION, tasks })
    this.index = tasks
  }

  private dropFromIndex(id: string): void {
    if (this.index.some((t) => t.id === id)) this.writeIndex(this.index.filter((t) => t.id !== id))
  }

  private taskFile(id: string): string {
    return join(this.tasksDir, `${id}.json`)
  }

  private taskFileNames(): string[] {
    try {
      return readdirSync(this.tasksDir).filter((n) => n.endsWith('.json') && isValidTaskId(n.slice(0, -5)))
    } catch {
      return []
    }
  }
}

// -----------------------------------------------------------------------------

function summarize(t: TaskRecord): TaskSummary {
  const s: TaskSummary = {
    id: t.id,
    goal: t.goal,
    provider: t.provider,
    model: t.model,
    startedAt: t.startedAt,
    status: t.status,
    stepCount: t.steps.length,
    usage: { ...t.usage }
  }
  if (t.endedAt !== undefined) s.endedAt = t.endedAt
  if (t.summary !== undefined) s.summary = t.summary
  return s
}

function sortNewestFirst(list: TaskSummary[]): void {
  list.sort((a, b) => b.startedAt - a.startedAt)
}

function cleanTask(task: TaskRecord, keepThumbnails: boolean, secrets: string[]): TaskRecord {
  const r = (s: string): string => redactSecrets(s, secrets)
  const out: TaskRecord = {
    ...structuredClone(task),
    goal: r(task.goal),
    steps: task.steps.map((s) => {
      const step: StepRecord = { ...s, detail: r(s.detail), reason: r(s.reason) }
      if (s.error !== undefined) step.error = r(s.error)
      if (!keepThumbnails || !isOurThumbnail(s.thumbnail)) delete step.thumbnail
      return step
    })
  }
  if (task.summary !== undefined) out.summary = r(task.summary)
  return out
}

function isOurThumbnail(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith(THUMBNAIL_PREFIX) && v.length <= MAX_THUMBNAIL_LENGTH
}

// Files on disk are input too: check their shape before handing them to the UI.

const STATUSES: ReadonlySet<string> = new Set<AgentStatus>([
  'idle',
  'running',
  'paused',
  'awaiting_confirmation',
  'stopping',
  'completed',
  'failed',
  'stopped'
])

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function parseUsage(v: unknown): TaskRecord['usage'] | null {
  if (!isRecord(v) || !isNum(v.inputTokens) || !isNum(v.outputTokens) || !isNum(v.requests)) return null
  return { inputTokens: v.inputTokens, outputTokens: v.outputTokens, requests: v.requests }
}

function parseBase(v: unknown): Omit<TaskSummary, 'stepCount'> | null {
  if (!isRecord(v)) return null
  const usage = parseUsage(v.usage)
  if (
    !isValidTaskId(v.id) ||
    typeof v.goal !== 'string' ||
    typeof v.provider !== 'string' ||
    typeof v.model !== 'string' ||
    !isNum(v.startedAt) ||
    typeof v.status !== 'string' ||
    !STATUSES.has(v.status) ||
    !usage
  ) {
    return null
  }
  const out: Omit<TaskSummary, 'stepCount'> = {
    id: v.id,
    goal: v.goal,
    provider: v.provider as TaskSummary['provider'],
    model: v.model,
    startedAt: v.startedAt,
    status: v.status as AgentStatus,
    usage
  }
  if (isNum(v.endedAt)) out.endedAt = v.endedAt
  if (typeof v.summary === 'string') out.summary = v.summary
  return out
}

function parseSummary(v: unknown): TaskSummary | null {
  const base = parseBase(v)
  if (!base || !isRecord(v) || !isNum(v.stepCount)) return null
  return { ...base, stepCount: v.stepCount }
}

function parseStep(v: unknown): StepRecord | null {
  if (
    !isRecord(v) ||
    !isNum(v.index) ||
    !isNum(v.startedAt) ||
    !isNum(v.durationMs) ||
    typeof v.action !== 'string' ||
    typeof v.detail !== 'string' ||
    typeof v.reason !== 'string' ||
    !['ok', 'error', 'rejected', 'denied'].includes(v.outcome as string)
  ) {
    return null
  }
  const step: StepRecord = {
    index: v.index,
    startedAt: v.startedAt,
    durationMs: v.durationMs,
    action: v.action,
    detail: v.detail,
    reason: v.reason,
    outcome: v.outcome as StepRecord['outcome']
  }
  if (typeof v.error === 'string') step.error = v.error
  if (typeof v.screenChanged === 'boolean') step.screenChanged = v.screenChanged
  if (isOurThumbnail(v.thumbnail)) step.thumbnail = v.thumbnail
  return step
}

function parseTask(v: unknown): TaskRecord | null {
  const base = parseBase(v)
  if (!base || !isRecord(v) || !Array.isArray(v.steps)) return null
  const steps = v.steps.map(parseStep)
  if (steps.some((s) => s === null)) return null
  return { ...base, steps: steps as StepRecord[] }
}
