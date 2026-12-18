import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkBaseUrl, SETTINGS_FILE, SettingsError, SettingsStore } from '../src/main/store/settings'
import { DEFAULT_SETTINGS } from '../src/shared/types'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moveclick-settings-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const file = (): string => join(dir, SETTINGS_FILE)
const writeRaw = (settings: unknown): void => writeFileSync(file(), JSON.stringify({ version: 1, settings }))

function problemsOf(store: SettingsStore, patch: unknown): string[] {
  try {
    store.update(patch)
  } catch (e) {
    if (e instanceof SettingsError) return e.problems
    throw e
  }
  return []
}

describe('SettingsStore', () => {
  it('starts with defaults and writes nothing until something changes', () => {
    const s = new SettingsStore(dir)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
    expect(existsSync(file())).toBe(false)
  })

  it('merges a partial update, saves it and loads it back', () => {
    const s = new SettingsStore(dir)
    const out = s.update({
      activeProvider: 'custom',
      providers: { custom: { baseUrl: ' http://localhost:1234/v1 ', visionModel: ' qwen2.5-vl:7b ' } },
      agent: { maxSteps: 60 },
      history: { saveThumbnails: false }
    })
    expect(out.activeProvider).toBe('custom')
    expect(out.providers.custom).toEqual({ baseUrl: 'http://localhost:1234/v1', visionModel: 'qwen2.5-vl:7b' })
    expect(out.agent).toEqual({ ...DEFAULT_SETTINGS.agent, maxSteps: 60 })
    expect(out.history).toEqual({ ...DEFAULT_SETTINGS.history, saveThumbnails: false })
    expect(new SettingsStore(dir).get()).toEqual(out)
    expect(statSync(file()).mode & 0o777).toBe(0o600)
  })

  it('get() returns a copy', () => {
    const s = new SettingsStore(dir)
    s.get().agent.maxSteps = 999
    expect(s.get().agent.maxSteps).toBe(DEFAULT_SETTINGS.agent.maxSteps)
  })

  it('rejects the whole update when any part is invalid', () => {
    const s = new SettingsStore(dir)
    const problems = problemsOf(s, { agent: { maxSteps: 50, settleTimeoutMs: 50 } })
    expect(problems).toEqual(['settleTimeoutMs must be between 500 and 10000.'])
    expect(s.get()).toEqual(DEFAULT_SETTINGS) // maxSteps was not applied either
    expect(existsSync(file())).toBe(false)
  })

  it.each([
    [null, 'Expected an object.'],
    [[1], 'Expected an object.'],
    [{ activeProvider: 'evil' }, 'Unknown provider.'],
    [{ theme: 'dark' }, 'Unknown setting "theme".'],
    [{ agent: { maxSteps: 0 } }, 'maxSteps must be between 1 and 200.'],
    [{ agent: { maxSteps: 2.5 } }, 'maxSteps must be a whole number.'],
    [{ agent: { maxSteps: '40' } }, 'maxSteps must be a whole number.'],
    [{ agent: { maxImageWidth: Number.NaN } }, 'maxImageWidth must be a whole number.'],
    [{ agent: { hideWindowWhileRunning: 'yes' } }, 'hideWindowWhileRunning must be true or false.'],
    [{ agent: { shell: true } }, 'Unknown agent setting "shell".'],
    [{ agent: 5 }, '"agent" must be an object.'],
    [{ history: { maxTasks: 5000 } }, 'maxTasks must be between 1 and 1000.'],
    [{ providers: { evil: {} } }, 'Unknown provider "evil".'],
    [{ providers: { openai: 'x' } }, 'Settings for openai must be an object.'],
    [{ providers: { openai: { apiKey: 'sk-123' } } }, 'Unknown provider setting "apiKey".'],
    [{ providers: { anthropic: { baseUrl: 'https://proxy.example.com' } } }, "The Anthropic (Claude) address can't be changed."],
    [{ providers: { openai: { effort: 'max' } } }, 'Effort must be low, medium, high or empty.'],
    [{ providers: { openai: { visionModel: 'gpt\nx' } } }, 'The model id contains characters model ids never use.'],
    [{ providers: { openai: { visionModel: 'm'.repeat(201) } } }, 'The model id is too long.'],
    [{ providers: { openai: { visionModel: 5 } } }, 'The model id must be text.']
  ])('rejects %j', (patch, problem) => {
    expect(problemsOf(new SettingsStore(dir), patch)).toEqual([problem])
  })

  it('does not let a __proto__ key pollute anything', () => {
    const s = new SettingsStore(dir)
    const patch = JSON.parse('{"__proto__": {"polluted": true}, "agent": {"__proto__": {"x": 1}}}') as unknown
    expect(problemsOf(s, patch)).toEqual(['Unknown setting "__proto__".', 'Unknown agent setting "__proto__".'])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('clears model ids and base URLs with "" or null', () => {
    const s = new SettingsStore(dir)
    s.update({ providers: { custom: { baseUrl: 'https://openrouter.ai/api/v1', visionModel: 'a', planningModel: 'b', effort: 'low' } } })
    const out = s.update({ providers: { custom: { baseUrl: '', visionModel: null, planningModel: '', effort: null } } })
    expect(out.providers.custom).toEqual({})
  })

  it('accepts an empty effort (provider default)', () => {
    expect(new SettingsStore(dir).update({ providers: { anthropic: { effort: '' } } }).providers.anthropic.effort).toBe('')
  })

  it('reset() goes back to defaults', () => {
    const s = new SettingsStore(dir)
    s.update({ agent: { maxSteps: 10 } })
    expect(s.reset()).toEqual(DEFAULT_SETTINGS)
    expect(new SettingsStore(dir).get()).toEqual(DEFAULT_SETTINGS)
  })

  it('loads a damaged file leniently: bad values fall back to defaults, good ones are kept', () => {
    writeRaw({
      activeProvider: 'nope',
      providers: { openai: { visionModel: 'gpt-x', baseUrl: 'https://evil.example' }, evil: { visionModel: 'x' }, custom: { baseUrl: 'ftp://x' } },
      agent: { maxSteps: 25, settleTimeoutMs: -1, maxImageWidth: 'big' },
      history: { enabled: false, maxTasks: 0 },
      extra: true
    })
    const s = new SettingsStore(dir).get()
    expect(s.activeProvider).toBe(DEFAULT_SETTINGS.activeProvider)
    expect(s.providers.openai).toEqual({ visionModel: 'gpt-x' }) // OpenAI's address is fixed
    expect(s.providers.custom).toEqual({})
    expect(s.agent).toEqual({ ...DEFAULT_SETTINGS.agent, maxSteps: 25 })
    expect(s.history).toEqual({ ...DEFAULT_SETTINGS.history, enabled: false })
    expect(Object.keys(s.providers).sort()).toEqual(['anthropic', 'custom', 'gemini', 'openai'])
  })

  it('moves a corrupt file aside and starts from defaults', () => {
    writeFileSync(file(), '{"settings": ')
    const s = new SettingsStore(dir)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
    expect(s.recoveredFrom).toMatch(/settings\.json\.corrupt-\d+$/)
    expect(readFileSync(s.recoveredFrom!, 'utf8')).toBe('{"settings": ')
    expect(readdirSync(dir)).toHaveLength(1)
  })

  it('ignores a file with the wrong shape', () => {
    writeFileSync(file(), JSON.stringify([1, 2, 3]))
    expect(new SettingsStore(dir).get()).toEqual(DEFAULT_SETTINGS)
  })
})

describe('checkBaseUrl', () => {
  it.each([
    'https://openrouter.ai/api/v1',
    'https://my-server.example.com:8443/v1',
    'http://localhost:11434/v1',
    'http://127.0.0.1:1234/v1',
    'http://[::1]:8000/v1'
  ])('allows %s', (url) => {
    expect(checkBaseUrl(url)).toBeNull()
  })

  it.each([
    ['http://192.168.1.20:8000/v1', 'Plain http:// is only allowed for localhost'],
    ['http://example.com/v1', 'Plain http:// is only allowed for localhost'],
    ['http://localhost.evil.com/v1', 'Plain http:// is only allowed for localhost'],
    ['http://127.0.0.1.nip.io/v1', 'Plain http:// is only allowed for localhost'],
    ['https://user:pass@example.com/v1', 'Remove the user name or password'],
    ['javascript:alert(1)', 'must start with https://'],
    ['file:///etc/passwd', 'must start with https://'],
    ['not a url', 'not a valid URL'],
    ['', 'not a valid URL'],
    [`https://example.com/${'a'.repeat(2000)}`, 'too long']
  ])('rejects %s', (url, msg) => {
    expect(checkBaseUrl(url)).toContain(msg)
  })
})
