import type { OfflinePack, OfflinePackVersion, TrainingSize, VersionedOfflinePack } from './api'

export type AttemptResult = 'pending' | 'correct' | 'incorrect' | 'skipped' | 'conflict'

export interface OfflineAttempt {
  itemId: string
  text: string | null
  option?: number
  result: AttemptResult
}

export interface OfflineReport {
  correct: number
  incorrect: number
  skipped: number
  conflicts: number
}

export interface OfflineRecord {
  ownerId: string
  key: string
  nextKey: string | null
  preparedAt: number
  pack:
    | (Omit<OfflinePack, 'requested_size'> & { requested_size?: TrainingSize })
    | VersionedOfflinePack
    | null
  packVersion?: OfflinePackVersion
  attempts: OfflineAttempt[]
  finishedExerciseIds?: string[]
  report: OfflineReport | null
  retirements?: OfflineRetirement[]
}

export interface OfflineRetirement {
  key: string
  version: 1 | OfflinePackVersion
}

const LEGACY_KEY = 'current'
const EVENT = 'change'
const LOGOUT_KEY = 'lexicona-offline-signed-out'
const OWNER_KEY = 'lexicona-offline-owner'
const DISCARD_KEY = 'lexicona-offline-discard'
const OPT_IN_KEY = 'lexicona-offline-opt-in'
const listeners = new EventTarget()
let channel: BroadcastChannel | undefined

export function offlineStorageAvailable() {
  try {
    if (typeof indexedDB === 'undefined') return false
    localStorage.getItem(LOGOUT_KEY)
    return true
  } catch {
    return false
  }
}

export function offlineOptIn(ownerId: string | null | undefined): string | null {
  if (!ownerId || !offlineStorageAvailable()) return null
  try {
    return localStorage.getItem(`${OPT_IN_KEY}:${ownerId}`)
  } catch {
    return null
  }
}

export function setOfflineOptIn(ownerId: string, enabled: boolean) {
  const key = `${OPT_IN_KEY}:${ownerId}`
  if (enabled) localStorage.setItem(key, crypto.randomUUID())
  else localStorage.removeItem(key)
  listeners.dispatchEvent(new Event(key))
}

export function listenOfflineOptIn(ownerId: string, listener: () => void) {
  const key = `${OPT_IN_KEY}:${ownerId}`
  const changed = (event: StorageEvent) => {
    if (event.key === key || event.key === null) listener()
  }
  listeners.addEventListener(key, listener)
  window.addEventListener('storage', changed)
  return () => {
    listeners.removeEventListener(key, listener)
    window.removeEventListener('storage', changed)
  }
}

export function offlineSignedOut() {
  if (!offlineStorageAvailable()) return false
  try {
    return localStorage.getItem(LOGOUT_KEY) === '1'
  } catch {
    return false
  }
}

export function markOfflineSignedOut() {
  if (offlineStorageAvailable()) localStorage.setItem(LOGOUT_KEY, '1')
}

export function offlineOwner() {
  try {
    return localStorage.getItem(OWNER_KEY)
  } catch {
    return null
  }
}

export function setOfflineOwner(ownerId: string) {
  try {
    if (offlineStorageAvailable()) localStorage.setItem(OWNER_KEY, ownerId)
  } catch {
    // Offline access still requires an account-scoped pack.
  }
}

export function offlineDiscardRequested(ownerId: string) {
  try {
    return localStorage.getItem(`${DISCARD_KEY}:${ownerId}`) === '1'
  } catch {
    return true
  }
}

export function requestOfflineDiscard(ownerId: string) {
  localStorage.setItem(`${DISCARD_KEY}:${ownerId}`, '1')
}

export function clearOfflineDiscard(ownerId: string) {
  localStorage.removeItem(`${DISCARD_KEY}:${ownerId}`)
}

export function clearOfflineSignedOut() {
  if (offlineStorageAvailable()) localStorage.removeItem(LOGOUT_KEY)
}

export function listenOfflineSignOut(signedOut: () => void, ownerId?: string) {
  const listener = (event: StorageEvent) => {
    if (
      (event.key === LOGOUT_KEY && event.newValue === '1') ||
      (event.key === OWNER_KEY && ownerId !== undefined && event.newValue !== ownerId)
    )
      signedOut()
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}

function changes() {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('lexicona-offline')
    channel.onmessage = () => listeners.dispatchEvent(new Event(EVENT))
  }
  return channel
}

export function listenOfflineStorage(listener: () => void) {
  changes()
  listeners.addEventListener(EVENT, listener)
  return () => listeners.removeEventListener(EVENT, listener)
}

function notify() {
  listeners.dispatchEvent(new Event(EVENT))
  changes()?.postMessage(EVENT)
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lexicona-offline', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('practice')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

function readOwned(
  store: IDBObjectStore,
  ownerId: string,
  read: (record: OfflineRecord | undefined, legacy: boolean) => void,
) {
  const owned = store.get(`owner:${ownerId}`)
  owned.onsuccess = () => {
    const record = owned.result as OfflineRecord | undefined
    if (record !== undefined) {
      read(record.ownerId === ownerId ? record : undefined, false)
      return
    }
    // Older builds stored one record. Keep it in place until its own account
    // writes or explicitly deletes it, so switching accounts never drops it.
    const legacy = store.get(LEGACY_KEY)
    legacy.onsuccess = () => {
      const previous = legacy.result as OfflineRecord | undefined
      read(previous?.ownerId === ownerId ? previous : undefined, previous?.ownerId === ownerId)
    }
  }
}

export async function readOffline(ownerId: string | null): Promise<OfflineRecord | undefined> {
  if (!ownerId) return
  const db = await open()
  return new Promise<OfflineRecord | undefined>((resolve, reject) => {
    const transaction = db.transaction('practice')
    let record: OfflineRecord | undefined
    readOwned(transaction.objectStore('practice'), ownerId, (value) => {
      record = value
    })
    transaction.oncomplete = () => resolve(record)
    transaction.onabort = () => reject(transaction.error)
  }).finally(() => db.close())
}

export async function updateOffline(
  update: (record: OfflineRecord | undefined) => OfflineRecord | null | undefined,
  ownerId: string | null,
): Promise<void> {
  if (!ownerId) return
  const db = await open()
  let updated = false
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('practice', 'readwrite')
    const store = transaction.objectStore('practice')
    readOwned(store, ownerId, (record, legacy) => {
      try {
        const next = update(record)
        if (next === undefined || next === record) return
        if (next === null) store.delete(`owner:${ownerId}`)
        else {
          if (next.ownerId !== ownerId) throw new Error('offline_owner_changed')
          store.put(next, `owner:${ownerId}`)
        }
        if (legacy) store.delete(LEGACY_KEY)
        updated = true
      } catch (error) {
        transaction.abort()
        reject(error)
      }
    })
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  }).finally(() => db.close())
  if (updated) notify()
}
