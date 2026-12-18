// API keys, encrypted with the OS (Electron safeStorage: macOS Keychain, Windows DPAPI,
// Linux libsecret/KWallet) and written to <userData>/secrets.json.
//
// Rules:
// - No plaintext fallback. If the OS can't encrypt, keys are not saved and the user is told why.
// - Keys never leave the main process. The renderer only ever gets KeyStatus (hasKey + last 4).
// - No Electron import here: the cipher is passed in, so this file is tested in plain Node.

import { join } from 'node:path'
import { PROVIDERS, type KeyStatus, type KeyStoreStatus, type ProviderId } from '../../shared/types'
import { isRecord, readJson, writeJson } from './files'

/** The part of Electron's `safeStorage` this store uses. */
export interface SecretCipher {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  /** Linux only in Electron. */
  getSelectedStorageBackend?(): string
}

export type KeyStoreErrorCode = 'unavailable' | 'invalid_key' | 'unknown_provider' | 'unreadable'

export class KeyStoreError extends Error {
  constructor(
    message: string,
    readonly code: KeyStoreErrorCode
  ) {
    super(message)
    this.name = 'KeyStoreError'
  }
}

export const SECRETS_FILE = 'secrets.json'
const FILE_VERSION = 1
export const MAX_KEY_LENGTH = 1000
/** Printable ASCII, no spaces. Real API keys never contain anything else. */
const KEY_PATTERN = /^[\x21-\x7E]+$/
/** Shorter keys get no hint: showing 4 characters of a short key gives too much away. */
const HINT_MIN_LENGTH = 12

const PROVIDER_IDS = new Set<string>(PROVIDERS.map((p) => p.id))

export function isProviderId(v: unknown): v is ProviderId {
  return typeof v === 'string' && PROVIDER_IDS.has(v)
}

export interface KeyStoreOptions {
  /** Defaults to process.platform. */
  platform?: NodeJS.Platform
}

export class KeyStore {
  private readonly file: string
  private readonly platform: NodeJS.Platform
  /** provider → base64 of the encrypted key, as stored on disk. */
  private blobs = new Map<ProviderId, string>()

  constructor(
    dir: string,
    private readonly cipher: SecretCipher,
    opts: KeyStoreOptions = {}
  ) {
    this.file = join(dir, SECRETS_FILE)
    this.platform = opts.platform ?? process.platform
    this.load()
  }

  /** Whether keys can be saved here, with a reason the user can act on when they can't. */
  availability(): KeyStoreStatus {
    let available = false
    try {
      available = this.cipher.isEncryptionAvailable()
    } catch {
      available = false
    }
    if (available && this.platform === 'linux' && typeof this.cipher.getSelectedStorageBackend === 'function') {
      // 'basic_text' means Chromium would "encrypt" with a hardcoded password: that is plaintext.
      const backend = this.cipher.getSelectedStorageBackend()
      if (backend === 'basic_text' || backend === 'unknown') available = false
    }
    if (available) return { available: true }
    return {
      available: false,
      reason:
        this.platform === 'linux'
          ? 'No system keyring was found, so MoveClick will not save API keys. Install and unlock GNOME Keyring or KWallet, then restart MoveClick.'
          : this.platform === 'darwin'
            ? 'The macOS Keychain is not available, so MoveClick will not save API keys. Restart MoveClick and allow Keychain access when macOS asks.'
            : 'Secure storage is not available on this computer, so MoveClick will not save API keys.'
    }
  }

  /** Status of every provider's key. Never contains a key. */
  status(): KeyStatus[] {
    return PROVIDERS.map((p) => this.statusOf(p.id))
  }

  statusOf(provider: ProviderId): KeyStatus {
    this.assertProvider(provider)
    if (!this.blobs.has(provider)) return { provider, hasKey: false }
    try {
      const key = this.decrypt(provider)
      return key.length >= HINT_MIN_LENGTH
        ? { provider, hasKey: true, hint: key.slice(-4) }
        : { provider, hasKey: true }
    } catch {
      return { provider, hasKey: true, unreadable: true }
    }
  }

  /**
   * The decrypted key, for the main process only (building a provider client).
   * Returns undefined when no key is saved; throws KeyStoreError when one is saved but unreadable.
   */
  get(provider: ProviderId): string | undefined {
    this.assertProvider(provider)
    if (!this.blobs.has(provider)) return undefined
    try {
      return this.decrypt(provider)
    } catch (e) {
      if (e instanceof KeyStoreError) throw e
      throw new KeyStoreError(
        'The saved API key could not be decrypted (the system keychain entry may have changed). Enter the key again.',
        'unreadable'
      )
    }
  }

  /** Encrypts and saves a key, replacing any previous one. */
  set(provider: ProviderId, rawKey: unknown): KeyStatus {
    this.assertProvider(provider)
    const key = normalizeKey(rawKey)
    this.assertAvailable()

    const encrypted = this.cipher.encryptString(key)
    // Make sure the OS can give it back before we rely on it.
    if (this.cipher.decryptString(encrypted) !== key) {
      throw new KeyStoreError('Secure storage returned a different value. The key was not saved.', 'unavailable')
    }
    const next = new Map(this.blobs)
    next.set(provider, encrypted.toString('base64'))
    this.persist(next)
    this.blobs = next
    return this.statusOf(provider)
  }

  /** Deletes a provider's key. Returns false when there was none. */
  delete(provider: ProviderId): boolean {
    this.assertProvider(provider)
    if (!this.blobs.has(provider)) return false
    const next = new Map(this.blobs)
    next.delete(provider)
    this.persist(next)
    this.blobs = next
    return true
  }

  /** Every readable key, so the redactor can strip them from errors and logs. */
  knownSecrets(): string[] {
    const out: string[] = []
    for (const provider of this.blobs.keys()) {
      try {
        out.push(this.decrypt(provider))
      } catch {
        // Unreadable keys can't leak through us either.
      }
    }
    return out
  }

  // ---------------------------------------------------------------------------

  private load(): void {
    const res = readJson(this.file)
    if (res.kind !== 'ok' || !isRecord(res.value) || !isRecord(res.value.keys)) return
    for (const [provider, blob] of Object.entries(res.value.keys)) {
      if (isProviderId(provider) && typeof blob === 'string' && blob.length > 0) this.blobs.set(provider, blob)
    }
  }

  private persist(blobs: Map<ProviderId, string>): void {
    writeJson(this.file, { version: FILE_VERSION, keys: Object.fromEntries(blobs) })
  }

  private decrypt(provider: ProviderId): string {
    this.assertAvailable()
    const blob = this.blobs.get(provider)
    if (!blob) throw new KeyStoreError('No key saved.', 'unreadable')
    return this.cipher.decryptString(Buffer.from(blob, 'base64'))
  }

  private assertAvailable(): void {
    const a = this.availability()
    if (!a.available) throw new KeyStoreError(a.reason ?? 'Secure storage is not available.', 'unavailable')
  }

  private assertProvider(provider: unknown): asserts provider is ProviderId {
    if (!isProviderId(provider)) throw new KeyStoreError('Unknown provider.', 'unknown_provider')
  }
}

/** Trims and checks a key typed or pasted by the user. */
export function normalizeKey(raw: unknown): string {
  if (typeof raw !== 'string') throw new KeyStoreError('The API key must be text.', 'invalid_key')
  const key = raw.trim()
  if (key.length === 0) throw new KeyStoreError('The API key is empty.', 'invalid_key')
  if (key.length > MAX_KEY_LENGTH) throw new KeyStoreError('The API key is too long.', 'invalid_key')
  if (!KEY_PATTERN.test(key)) {
    throw new KeyStoreError('The API key contains spaces or characters that API keys never use. Paste it again.', 'invalid_key')
  }
  return key
}
