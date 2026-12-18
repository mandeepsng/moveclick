// User settings in <userData>/settings.json. Never contains API keys (those are in the KeyStore).
//
// Loading is lenient: a missing, corrupt or out-of-range value falls back to its default, so a
// bad file can never stop the app from starting. Saving is strict: `update()` rejects the whole
// change with a list of problems, because that input comes from the renderer.

import { join } from 'node:path'
import {
  DEFAULT_SETTINGS,
  PROVIDERS,
  SETTING_LIMITS,
  type AgentSettings,
  type Effort,
  type HistorySettings,
  type ProviderId,
  type ProviderSettings,
  type Settings
} from '../../shared/types'
import { isRecord, readJson, writeJson } from './files'
import { isProviderId } from './keystore'

export const SETTINGS_FILE = 'settings.json'
const FILE_VERSION = 1
export const MAX_MODEL_ID_LENGTH = 200
export const MAX_BASE_URL_LENGTH = 2000
const MODEL_ID_PATTERN = /^[\x20-\x7E]+$/
const EFFORTS: readonly Effort[] = ['', 'low', 'medium', 'high']

export interface SettingsPatch {
  activeProvider?: ProviderId
  providers?: Partial<Record<ProviderId, Partial<Record<keyof ProviderSettings, string | null>>>>
  agent?: Partial<AgentSettings>
  history?: Partial<HistorySettings>
}

export class SettingsError extends Error {
  constructor(readonly problems: string[]) {
    super(`Settings not saved: ${problems.join(' ')}`)
    this.name = 'SettingsError'
  }
}

export class SettingsStore {
  private readonly file: string
  private current: Settings
  /** Set when settings.json was unreadable and moved aside at startup. */
  readonly recoveredFrom?: string

  constructor(dir: string) {
    this.file = join(dir, SETTINGS_FILE)
    const res = readJson(this.file)
    if (res.kind === 'corrupt') this.recoveredFrom = res.movedTo
    const raw = res.kind === 'ok' && isRecord(res.value) && isRecord(res.value.settings) ? res.value.settings : {}
    this.current = applyPatch(DEFAULT_SETTINGS, raw, 'lenient').value
  }

  get(): Settings {
    return structuredClone(this.current)
  }

  /** Validates and saves a partial change. Throws SettingsError and changes nothing if any part is invalid. */
  update(patch: unknown): Settings {
    const { value, problems } = applyPatch(this.current, patch, 'strict')
    if (problems.length > 0) throw new SettingsError(problems)
    this.persist(value)
    this.current = value
    return this.get()
  }

  reset(): Settings {
    const value = structuredClone(DEFAULT_SETTINGS)
    this.persist(value)
    this.current = value
    return this.get()
  }

  private persist(value: Settings): void {
    writeJson(this.file, { version: FILE_VERSION, settings: value })
  }
}

// -----------------------------------------------------------------------------
// Validation

type Mode = 'strict' | 'lenient'

/**
 * Returns `base` with `patch` applied. In strict mode every invalid or unknown field is a problem;
 * in lenient mode (loading from disk) they are skipped and the base value is kept.
 */
export function applyPatch(base: Settings, patch: unknown, mode: Mode): { value: Settings; problems: string[] } {
  const out = structuredClone(base)
  const problems: string[] = []
  const bad = (msg: string): void => {
    if (mode === 'strict') problems.push(msg)
  }

  if (!isRecord(patch)) {
    bad('Expected an object.')
    return { value: out, problems }
  }

  for (const [section, val] of Object.entries(patch)) {
    switch (section) {
      case 'activeProvider':
        if (isProviderId(val)) out.activeProvider = val
        else bad('Unknown provider.')
        break
      case 'providers':
        if (!isRecord(val)) {
          bad('"providers" must be an object.')
          break
        }
        for (const [id, p] of Object.entries(val)) {
          if (!isProviderId(id)) {
            bad(`Unknown provider "${clip(id)}".`)
            continue
          }
          if (!isRecord(p)) {
            bad(`Settings for ${id} must be an object.`)
            continue
          }
          applyProvider(out.providers[id], id, p, bad)
        }
        break
      case 'agent':
        if (isRecord(val)) applyAgent(out.agent, val, bad)
        else bad('"agent" must be an object.')
        break
      case 'history':
        if (isRecord(val)) applyHistory(out.history, val, bad)
        else bad('"history" must be an object.')
        break
      default:
        bad(`Unknown setting "${clip(section)}".`)
    }
  }
  return { value: out, problems }
}

function applyProvider(target: ProviderSettings, id: ProviderId, patch: Record<string, unknown>, bad: (m: string) => void): void {
  const meta = PROVIDERS.find((p) => p.id === id)!
  for (const [field, val] of Object.entries(patch)) {
    const clear = val === null || val === ''
    switch (field) {
      case 'baseUrl': {
        if (!meta.baseUrlEditable) {
          bad(`The ${meta.label} address can't be changed.`)
          break
        }
        if (clear) {
          delete target.baseUrl
          break
        }
        const err = checkBaseUrl(val)
        if (err) bad(err)
        else target.baseUrl = (val as string).trim()
        break
      }
      case 'visionModel':
      case 'planningModel': {
        if (clear) {
          delete target[field]
          break
        }
        const err = checkModelId(val)
        if (err) bad(err)
        else target[field] = (val as string).trim()
        break
      }
      case 'effort':
        if (val === null) delete target.effort
        else if (EFFORTS.includes(val as Effort)) target.effort = val as Effort
        else bad('Effort must be low, medium, high or empty.')
        break
      default:
        bad(`Unknown provider setting "${clip(field)}".`)
    }
  }
}

function applyAgent(target: AgentSettings, patch: Record<string, unknown>, bad: (m: string) => void): void {
  for (const [field, val] of Object.entries(patch)) {
    switch (field) {
      case 'maxSteps':
      case 'maxImageWidth':
      case 'maxImageHeight':
      case 'historyWindow':
      case 'settleTimeoutMs': {
        const err = checkInt(field, val)
        if (err) bad(err)
        else target[field] = val as number
        break
      }
      case 'hideWindowWhileRunning':
        if (typeof val === 'boolean') target[field] = val
        else bad(`${field} must be true or false.`)
        break
      default:
        bad(`Unknown agent setting "${clip(field)}".`)
    }
  }
}

function applyHistory(target: HistorySettings, patch: Record<string, unknown>, bad: (m: string) => void): void {
  for (const [field, val] of Object.entries(patch)) {
    switch (field) {
      case 'enabled':
      case 'saveThumbnails':
        if (typeof val === 'boolean') target[field] = val
        else bad(`${field} must be true or false.`)
        break
      case 'maxTasks': {
        const err = checkInt(field, val)
        if (err) bad(err)
        else target.maxTasks = val as number
        break
      }
      default:
        bad(`Unknown history setting "${clip(field)}".`)
    }
  }
}

function checkInt(field: keyof typeof SETTING_LIMITS, val: unknown): string | null {
  const { min, max } = SETTING_LIMITS[field]
  if (typeof val !== 'number' || !Number.isInteger(val)) return `${field} must be a whole number.`
  if (val < min || val > max) return `${field} must be between ${min} and ${max}.`
  return null
}

export function checkModelId(val: unknown): string | null {
  if (typeof val !== 'string') return 'The model id must be text.'
  const s = val.trim()
  if (s.length === 0) return 'The model id is empty.'
  if (s.length > MAX_MODEL_ID_LENGTH) return 'The model id is too long.'
  if (!MODEL_ID_PATTERN.test(s)) return 'The model id contains characters model ids never use.'
  return null
}

/**
 * HTTPS anywhere. Plain HTTP only to this computer (local servers such as Ollama or LM Studio),
 * because over HTTP the API key would cross the network unencrypted.
 */
export function checkBaseUrl(val: unknown): string | null {
  if (typeof val !== 'string') return 'The address must be text.'
  const s = val.trim()
  if (s.length > MAX_BASE_URL_LENGTH) return 'The address is too long.'
  let url: URL
  try {
    url = new URL(s)
  } catch {
    return 'The address is not a valid URL. Example: https://openrouter.ai/api/v1'
  }
  if (url.username || url.password) return 'Remove the user name or password from the address. Put the key in the API key field.'
  if (url.protocol === 'https:') return null
  if (url.protocol === 'http:') {
    if (isLoopback(url.hostname)) return null
    return 'Use https:// for servers on other computers. Plain http:// is only allowed for localhost, so your API key is never sent unencrypted.'
  }
  return 'The address must start with https:// (or http://localhost for a local server).'
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host)
}

function clip(s: string): string {
  return s.length > 40 ? `${s.slice(0, 40)}…` : s
}
