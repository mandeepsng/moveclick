import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HistoryStore, INTERRUPTED_SUMMARY, MAX_THUMBNAIL_LENGTH } from '../src/main/store/history'
import { openStores } from '../src/main/store'
import { DEFAULT_SETTINGS, type HistorySettings, type StepRecord, type TaskRecord } from '../src/shared/types'
import { FakeCipher } from './helpers/fake-cipher'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moveclick-history-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const ON: HistorySettings = { ...DEFAULT_SETTINGS.history }
const THUMB = `data:image/jpeg;base64,${'A'.repeat(400)}`
const tasksDir = (): string => join(dir, 'history', 'tasks')
const indexFile = (): string => join(dir, 'history', 'index.json')

function step(index: number, extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index,
    startedAt: 1000 + index * 100,
    durationMs: 50,
    action: 'click',
    detail: `click (${index}, ${index})`,
    reason: 'open the menu',
    outcome: 'ok',
    screenChanged: true,
    thumbnail: THUMB,
    ...extra
  }
}

function task(id: string, startedAt: number, extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    goal: `goal ${id}`,
    provider: 'anthropic',
    model: 'some-model',
    startedAt,
    endedAt: startedAt + 500,
    status: 'completed',
    summary: 'done',
    steps: [step(1), step(2)],
    usage: { inputTokens: 100, outputTokens: 20, requests: 2 },
    ...extra
  }
}

describe('HistoryStore', () => {
  it('saves a task, lists a summary and returns the full task', () => {
    const h = new HistoryStore(dir)
    const t = task('t1', 5000)
    h.save(t, ON)
    expect(h.list()).toEqual([
      { id: 't1', goal: 'goal t1', provider: 'anthropic', model: 'some-model', startedAt: 5000, endedAt: 5500, status: 'completed', summary: 'done', stepCount: 2, usage: t.usage }
    ])
    expect(h.get('t1')).toEqual(t)
    expect(new HistoryStore(dir).get('t1')).toEqual(t)
  })

  it('lists newest first and replaces a task saved twice', () => {
    const h = new HistoryStore(dir)
    h.save(task('old', 1000), ON)
    h.save(task('new', 3000), ON)
    h.save(task('mid', 2000, { status: 'running', steps: [] }), ON)
    h.save(task('mid', 2000), ON)
    expect(h.list().map((t) => [t.id, t.status, t.stepCount])).toEqual([
      ['new', 'completed', 2],
      ['mid', 'completed', 2],
      ['old', 'completed', 2]
    ])
  })

  it('redacts API keys from everything it writes', () => {
    const key = 'my-custom-endpoint-secret-123'
    const h = new HistoryStore(dir)
    h.save(
      task('t1', 1, {
        goal: `use key ${key} to log in`,
        summary: 'failed: 401 for sk-ant-api03-AAAAAAAAAAAAAAAAAAAA',
        steps: [step(1, { detail: `type_text "${key}"`, reason: `paste ${key}`, error: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' })]
      }),
      ON,
      [key]
    )
    const raw = readFileSync(join(tasksDir(), 't1.json'), 'utf8') + readFileSync(indexFile(), 'utf8')
    expect(raw).not.toContain(key)
    expect(raw).not.toContain('sk-ant-api03-AAAA')
    expect(raw).not.toContain('abcdefghijklmnopqrstuvwxyz')
    const saved = h.get('t1')!
    expect(saved.goal).toBe('use key [REDACTED] to log in')
    expect(saved.steps[0]!.detail).toBe('type_text "[REDACTED]"')
  })

  it('drops thumbnails when they are turned off', () => {
    const h = new HistoryStore(dir)
    h.save(task('t1', 1), { ...ON, saveThumbnails: false })
    expect(h.get('t1')!.steps.every((s) => s.thumbnail === undefined)).toBe(true)
  })

  it('drops thumbnails that are not small JPEG data URLs', () => {
    const h = new HistoryStore(dir)
    h.save(
      task('t1', 1, {
        steps: [
          step(1, { thumbnail: 'data:text/html;base64,PHNjcmlwdD4=' }),
          step(2, { thumbnail: 'https://example.com/x.jpg' }),
          step(3, { thumbnail: `data:image/jpeg;base64,${'A'.repeat(MAX_THUMBNAIL_LENGTH)}` }),
          step(4)
        ]
      }),
      ON
    )
    expect(h.get('t1')!.steps.map((s) => s.thumbnail !== undefined)).toEqual([false, false, false, true])
  })

  it('saves nothing when history is off', () => {
    const h = new HistoryStore(dir)
    h.save(task('t1', 1), { ...ON, enabled: false })
    expect(h.list()).toEqual([])
    expect(existsSync(join(dir, 'history'))).toBe(false)
  })

  it('keeps at most maxTasks, deleting the oldest files', () => {
    const h = new HistoryStore(dir)
    for (let i = 1; i <= 5; i++) h.save(task(`t${i}`, i * 1000), { ...ON, maxTasks: 3 })
    expect(h.list().map((t) => t.id)).toEqual(['t5', 't4', 't3'])
    expect(readdirSync(tasksDir()).sort()).toEqual(['t3.json', 't4.json', 't5.json'])
  })

  it('never prunes the task it was just asked to save', () => {
    const h = new HistoryStore(dir)
    h.save(task('new1', 9000), ON)
    h.save(task('new2', 8000), ON)
    h.save(task('ancient', 1), { ...ON, maxTasks: 2 })
    expect(h.list().map((t) => t.id)).toEqual(['new1', 'ancient'])
  })

  it('rejects ids that could escape the history folder', () => {
    const h = new HistoryStore(dir)
    writeFileSync(join(dir, 'secrets.json'), '{"keys":{}}')
    for (const id of ['../secrets', '..', 'a/b', '', 'x'.repeat(65), 'a.json', null, 5]) {
      expect(() => h.save(task(id as string, 1), ON)).toThrow('Invalid task id.')
      expect(h.get(id)).toBeUndefined()
      expect(h.delete(id)).toBe(false)
    }
    expect(existsSync(join(dir, 'secrets.json'))).toBe(true)
  })

  it('deletes one task, or all of them', () => {
    const h = new HistoryStore(dir)
    h.save(task('a', 1), ON)
    h.save(task('b', 2), ON)
    h.save(task('c', 3), ON)
    expect(h.delete('b')).toBe(true)
    expect(h.delete('b')).toBe(false)
    expect(h.list().map((t) => t.id)).toEqual(['c', 'a'])
    expect(existsSync(join(tasksDir(), 'b.json'))).toBe(false)
    h.clear()
    expect(h.list()).toEqual([])
    expect(readdirSync(tasksDir())).toEqual([])
    expect(new HistoryStore(dir).list()).toEqual([])
  })

  it('marks tasks cut off by a quit or crash as failed', () => {
    const h = new HistoryStore(dir)
    h.save(task('running', 1000, { status: 'running', endedAt: undefined, summary: undefined }), ON)
    h.save(task('paused', 2000, { status: 'awaiting_confirmation', endedAt: undefined, steps: [] }), ON)
    h.save(task('fine', 3000), ON)
    const fresh = new HistoryStore(dir)
    expect(fresh.recoverInterrupted()).toBe(2)
    const r = fresh.get('running')!
    expect(r).toMatchObject({ status: 'failed', summary: INTERRUPTED_SUMMARY, endedAt: 1000 + 200 + 50 })
    expect(fresh.get('paused')).toMatchObject({ status: 'failed', endedAt: 2000 })
    expect(fresh.get('fine')!.summary).toBe('done')
    expect(new HistoryStore(dir).list().map((t) => t.status)).toEqual(['completed', 'failed', 'failed'])
    expect(fresh.recoverInterrupted()).toBe(0)
  })

  it('rebuilds a lost or corrupt index from the task files', () => {
    const h = new HistoryStore(dir)
    h.save(task('a', 1), ON)
    h.save(task('b', 2), ON)
    writeFileSync(indexFile(), 'garbage')
    expect(new HistoryStore(dir).list().map((t) => t.id)).toEqual(['b', 'a'])
    expect(readdirSync(join(dir, 'history')).some((n) => n.startsWith('index.json.corrupt-'))).toBe(true)
    rmSync(indexFile())
    expect(new HistoryStore(dir).list().map((t) => t.id)).toEqual(['b', 'a'])
  })

  it('a task whose file is missing or damaged disappears from the list instead of breaking it', () => {
    const h = new HistoryStore(dir)
    h.save(task('gone', 1), ON)
    h.save(task('bad', 2), ON)
    h.save(task('ok', 3), ON)
    rmSync(join(tasksDir(), 'gone.json'))
    writeFileSync(join(tasksDir(), 'bad.json'), JSON.stringify({ version: 1, task: { id: 'bad', steps: 'nope' } }))
    expect(h.get('gone')).toBeUndefined()
    expect(h.get('bad')).toBeUndefined()
    expect(h.list().map((t) => t.id)).toEqual(['ok'])
  })

  it('does not trust task files: a renamed file or a bad step is rejected', () => {
    const h = new HistoryStore(dir)
    h.save(task('a', 1), ON)
    const raw = JSON.parse(readFileSync(join(tasksDir(), 'a.json'), 'utf8')) as { task: TaskRecord }
    writeFileSync(join(tasksDir(), 'b.json'), JSON.stringify(raw)) // id inside says "a"
    expect(h.get('b')).toBeUndefined()
    raw.task.steps[0]!.outcome = 'pwned' as never
    writeFileSync(join(tasksDir(), 'a.json'), JSON.stringify(raw))
    expect(h.get('a')).toBeUndefined()
  })
})

describe('openStores', () => {
  it('creates the folder, opens all three stores and recovers interrupted tasks', () => {
    const root = join(dir, 'userData')
    const first = openStores(root, new FakeCipher(), { platform: 'darwin' })
    first.history.save(task('t1', 1, { status: 'running' }), first.settings.get().history)
    first.keys.set('openai', 'sk-proj-0123456789abcdefghijklmnop-1234')

    const second = openStores(root, new FakeCipher(), { platform: 'darwin' })
    expect(second.history.list()[0]!.status).toBe('failed')
    expect(second.keys.statusOf('openai')).toMatchObject({ hasKey: true, hint: '1234' })
    expect(second.settings.get()).toEqual(DEFAULT_SETTINGS)
  })
})
