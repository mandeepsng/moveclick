import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KeyStore, KeyStoreError, MAX_KEY_LENGTH, normalizeKey, SECRETS_FILE } from '../src/main/store/keystore'
import { FakeCipher } from './helpers/fake-cipher'

const ANTHROPIC_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-WXYZ'
const OPENAI_KEY = 'sk-proj-0123456789abcdefghijklmnop-1234'

let dir: string
let cipher: FakeCipher

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moveclick-keys-'))
  cipher = new FakeCipher()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const open = (platform: NodeJS.Platform = 'darwin'): KeyStore => new KeyStore(dir, cipher, { platform })
const fileText = (): string => readFileSync(join(dir, SECRETS_FILE), 'utf8')

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return e instanceof KeyStoreError ? e.code : `not a KeyStoreError: ${String(e)}`
  }
  return undefined
}

describe('KeyStore', () => {
  it('saves, reads back and survives a restart', () => {
    const ks = open()
    expect(ks.set('anthropic', ANTHROPIC_KEY)).toEqual({ provider: 'anthropic', hasKey: true, hint: 'WXYZ' })
    expect(ks.get('anthropic')).toBe(ANTHROPIC_KEY)
    expect(open().get('anthropic')).toBe(ANTHROPIC_KEY)
  })

  it('never writes the key in plaintext', () => {
    open().set('anthropic', ANTHROPIC_KEY)
    const text = fileText()
    expect(text).not.toContain(ANTHROPIC_KEY)
    expect(text).not.toContain('abcdefghijklmnop')
    expect(JSON.parse(text)).toMatchObject({ version: 1, keys: { anthropic: expect.any(String) } })
  })

  it('writes the file readable by the owner only', () => {
    open().set('openai', OPENAI_KEY)
    expect(statSync(join(dir, SECRETS_FILE)).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual([SECRETS_FILE]) // no temp files left behind
  })

  it('status lists every provider and never contains a key', () => {
    const ks = open()
    ks.set('anthropic', ANTHROPIC_KEY)
    ks.set('openai', OPENAI_KEY)
    const status = ks.status()
    expect(status.map((s) => s.provider)).toEqual(['anthropic', 'openai', 'gemini', 'custom'])
    expect(status.filter((s) => s.hasKey).map((s) => s.hint)).toEqual(['WXYZ', '1234'])
    const json = JSON.stringify(status)
    expect(json).not.toContain(ANTHROPIC_KEY)
    expect(json).not.toContain(OPENAI_KEY)
  })

  it('gives no hint for short keys', () => {
    const ks = open()
    expect(ks.set('custom', 'local-key')).toEqual({ provider: 'custom', hasKey: true })
  })

  it('replaces and deletes keys', () => {
    const ks = open()
    ks.set('openai', OPENAI_KEY)
    ks.set('openai', 'sk-proj-replacement-key-000000000000-9999')
    expect(ks.get('openai')).toBe('sk-proj-replacement-key-000000000000-9999')
    expect(ks.delete('openai')).toBe(true)
    expect(ks.delete('openai')).toBe(false)
    expect(ks.get('openai')).toBeUndefined()
    expect(open().statusOf('openai')).toEqual({ provider: 'openai', hasKey: false })
  })

  it('trims pasted keys', () => {
    const ks = open()
    ks.set('anthropic', `  ${ANTHROPIC_KEY}\n`)
    expect(ks.get('anthropic')).toBe(ANTHROPIC_KEY)
  })

  it('rejects keys that are not plausible API keys', () => {
    for (const bad of ['', '   ', 'two words-in-key', 'sk-abc\ndef', 'sk-ünïcode-key', 'x'.repeat(MAX_KEY_LENGTH + 1), 42, null, undefined, {}]) {
      expect(codeOf(() => normalizeKey(bad)), JSON.stringify(bad)).toBe('invalid_key')
    }
    expect(normalizeKey('x'.repeat(MAX_KEY_LENGTH))).toHaveLength(MAX_KEY_LENGTH)
  })

  it('rejects unknown providers, including prototype keys', () => {
    const ks = open()
    for (const p of ['evil', '__proto__', 'constructor', '', 'Anthropic']) {
      expect(codeOf(() => ks.set(p as never, ANTHROPIC_KEY))).toBe('unknown_provider')
      expect(codeOf(() => ks.get(p as never))).toBe('unknown_provider')
      expect(codeOf(() => ks.delete(p as never))).toBe('unknown_provider')
    }
  })

  it('refuses to save when OS encryption is unavailable (no plaintext fallback)', () => {
    cipher.available = false
    const ks = open()
    expect(ks.availability()).toMatchObject({ available: false, reason: expect.stringContaining('Keychain') })
    expect(codeOf(() => ks.set('anthropic', ANTHROPIC_KEY))).toBe('unavailable')
    expect(readdirSync(dir)).toEqual([])
  })

  it('treats a throwing availability check as unavailable', () => {
    cipher.isEncryptionAvailable = () => {
      throw new Error('called before app ready')
    }
    expect(open().availability().available).toBe(false)
  })

  it("on Linux, refuses Chromium's basic_text backend (a hardcoded password is plaintext)", () => {
    for (const backend of ['basic_text', 'unknown']) {
      cipher.backend = backend
      const ks = open('linux')
      expect(ks.availability()).toMatchObject({ available: false, reason: expect.stringContaining('keyring') })
      expect(codeOf(() => ks.set('openai', OPENAI_KEY))).toBe('unavailable')
    }
    cipher.backend = 'gnome_libsecret'
    expect(open('linux').availability()).toEqual({ available: true })
    // The backend check is Linux-only.
    cipher.backend = 'basic_text'
    expect(open('darwin').availability()).toEqual({ available: true })
  })

  it('does not save when the OS returns a different value than it was given', () => {
    cipher.corruptRoundTrip = true
    expect(codeOf(() => open().set('openai', OPENAI_KEY))).toBe('unavailable')
    expect(readdirSync(dir)).toEqual([])
  })

  it('reports a key it can no longer decrypt, and accepts it again', () => {
    open().set('anthropic', ANTHROPIC_KEY)
    open().set('openai', OPENAI_KEY)
    cipher.secret = 9 // keychain entry replaced, e.g. after reinstalling
    const ks = open()
    expect(ks.statusOf('anthropic')).toEqual({ provider: 'anthropic', hasKey: true, unreadable: true })
    expect(codeOf(() => ks.get('anthropic'))).toBe('unreadable')
    expect(ks.knownSecrets()).toEqual([])
    ks.set('anthropic', ANTHROPIC_KEY)
    expect(ks.get('anthropic')).toBe(ANTHROPIC_KEY)
    expect(ks.statusOf('openai').unreadable).toBe(true)
  })

  it('knownSecrets returns every readable key (for the redactor)', () => {
    const ks = open()
    ks.set('anthropic', ANTHROPIC_KEY)
    ks.set('custom', 'local-key')
    expect(ks.knownSecrets().sort()).toEqual([ANTHROPIC_KEY, 'local-key'].sort())
  })

  it('moves a corrupt file aside and starts empty', () => {
    writeFileSync(join(dir, SECRETS_FILE), '{not json')
    const ks = open()
    expect(ks.status().every((s) => !s.hasKey)).toBe(true)
    expect(readdirSync(dir).some((n) => n.startsWith(`${SECRETS_FILE}.corrupt-`))).toBe(true)
    ks.set('openai', OPENAI_KEY)
    expect(open().get('openai')).toBe(OPENAI_KEY)
  })

  it('ignores unknown providers and junk values in the file', () => {
    const good = cipher.encryptString(OPENAI_KEY).toString('base64')
    writeFileSync(join(dir, SECRETS_FILE), JSON.stringify({ version: 1, keys: { openai: good, evil: good, gemini: 5, custom: '' } }))
    const ks = open()
    expect(ks.status().filter((s) => s.hasKey).map((s) => s.provider)).toEqual(['openai'])
    ks.set('anthropic', ANTHROPIC_KEY)
    expect(Object.keys(JSON.parse(fileText()).keys).sort()).toEqual(['anthropic', 'openai'])
  })

  it('a failed write leaves the previous keys in place', () => {
    const ks = open()
    ks.set('openai', OPENAI_KEY)
    rmSync(dir, { recursive: true, force: true })
    writeFileSync(dir, 'a file where the folder was') // makes the next write fail
    expect(() => ks.set('anthropic', ANTHROPIC_KEY)).toThrow()
    expect(ks.statusOf('anthropic').hasKey).toBe(false)
    expect(ks.get('openai')).toBe(OPENAI_KEY)
    rmSync(dir, { force: true })
  })
})
