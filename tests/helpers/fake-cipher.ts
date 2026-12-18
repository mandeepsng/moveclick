// Stands in for Electron's safeStorage. Output is not plaintext, and decrypting with a
// different "keychain secret" throws, like the real thing does.

import type { SecretCipher } from '../../src/main/store/keystore'

export class FakeCipher implements SecretCipher {
  available = true
  backend: string | undefined = undefined
  /** Change this to simulate the OS keychain entry being replaced. */
  secret = 7
  /** Make decrypt return something else, to simulate a broken backend. */
  corruptRoundTrip = false
  encryptCalls = 0

  isEncryptionAvailable(): boolean {
    return this.available
  }

  encryptString(plainText: string): Buffer {
    if (!this.available) throw new Error('Encryption is not available.')
    this.encryptCalls++
    const body = Buffer.from(plainText, 'utf8').map((b) => b ^ this.secret)
    return Buffer.concat([Buffer.from(`v${this.secret}:`), body])
  }

  decryptString(encrypted: Buffer): string {
    if (!this.available) throw new Error('Encryption is not available.')
    const tag = Buffer.from(`v${this.secret}:`)
    if (!encrypted.subarray(0, tag.length).equals(tag)) {
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
    }
    const text = Buffer.from(encrypted.subarray(tag.length).map((b) => b ^ this.secret)).toString('utf8')
    return this.corruptRoundTrip ? `${text}x` : text
  }

  getSelectedStorageBackend(): string {
    return this.backend ?? 'unknown'
  }
}
