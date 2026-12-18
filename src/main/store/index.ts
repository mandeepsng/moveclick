// Everything the app keeps on disk, under Electron's userData folder:
//   secrets.json   API keys, encrypted by the OS (KeyStore)
//   settings.json  provider/model choices and agent limits (SettingsStore)
//   history/       finished tasks (HistoryStore)
//
// The main process creates these once, after `app.whenReady()`:
//   openStores(app.getPath('userData'), safeStorage)

import { ensureDir } from './files'
import { HistoryStore } from './history'
import { KeyStore, type KeyStoreOptions, type SecretCipher } from './keystore'
import { SettingsStore } from './settings'

export { HistoryStore, isValidTaskId, INTERRUPTED_SUMMARY } from './history'
export { KeyStore, KeyStoreError, normalizeKey, isProviderId, type SecretCipher } from './keystore'
export { SettingsStore, SettingsError, checkBaseUrl, checkModelId, type SettingsPatch } from './settings'

export interface Stores {
  keys: KeyStore
  settings: SettingsStore
  history: HistoryStore
}

export function openStores(dir: string, cipher: SecretCipher, opts: KeyStoreOptions = {}): Stores {
  ensureDir(dir)
  const stores: Stores = {
    keys: new KeyStore(dir, cipher, opts),
    settings: new SettingsStore(dir),
    history: new HistoryStore(dir)
  }
  stores.history.recoverInterrupted()
  return stores
}
