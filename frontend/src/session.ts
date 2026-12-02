import { QueryCache, QueryClient, MutationCache, useQuery } from '@tanstack/react-query'
import { cancelSpeech } from './speech'
import { ApiError, api, isCurrentApiError, setCsrfToken, type Session } from './api'
import {
  clearOfflineSignedOut,
  markOfflineSignedOut,
  offlineOwner,
  offlineSignedOut,
  offlineStorageAvailable,
  updateOffline,
  setOfflineOwner,
} from './offlineStorage'

const SESSION_KEY = ['session']
const EXPLICIT_LOGIN_KEY = 'require-explicit-login'
let sessionRevision = 0
let accountRevision = 0
let adminRoleRevision = 0
let authTail: Promise<void> = Promise.resolve()

function requireExplicitLogin() {
  try {
    sessionStorage.setItem(EXPLICIT_LOGIN_KEY, '1')
  } catch {
    /* A blocked store fails closed below. */
  }
}

export function requiresExplicitLogin() {
  try {
    return sessionStorage.getItem(EXPLICIT_LOGIN_KEY) === '1' || offlineSignedOut()
  } catch {
    return true
  }
}

function clearExplicitLogin() {
  sessionStorage.removeItem(EXPLICIT_LOGIN_KEY)
  clearOfflineSignedOut()
}

async function discardOtherOfflineAccount(ownerId: string, revision: number) {
  if (!offlineStorageAvailable()) return
  try {
    await updateOffline((record) =>
      revision === sessionRevision &&
      offlineOwner() === ownerId &&
      record &&
      record.ownerId !== ownerId
        ? null
        : undefined,
    )
  } catch {
    // The explicit account check still protects every use of offline storage.
  }
}

function lockOfflineSession() {
  try {
    markOfflineSignedOut()
  } catch {
    // Offline access already fails closed when the browser blocks local storage.
  }
}

export function revokeLocalSession() {
  const session = queryClient.getQueryData<Session | null>(SESSION_KEY)
  const owner = offlineOwner()
  if (!owner || owner === session?.user.id) lockOfflineSession()
  forgetSession()
}

function authChannel<T>(operation: () => Promise<T>): Promise<T> {
  const result = authTail.then(operation)
  authTail = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export function getSessionRevision() {
  return sessionRevision
}

export function getAccountRevision() {
  return accountRevision
}

export function isCurrentSession(revision: number, userId: string) {
  const current = queryClient.getQueryData<Session | null>(SESSION_KEY)
  const owner = offlineOwner()
  return (
    revision === sessionRevision &&
    current?.user.id === userId &&
    (!owner || owner === userId) &&
    !requiresExplicitLogin()
  )
}

export function isCurrentAdminSession(revision: number, userId: string) {
  return (
    isCurrentSession(revision, userId) &&
    queryClient.getQueryData<Session | null>(SESSION_KEY)?.user.is_admin === true
  )
}

export function refreshAdminSession(revision: number, userId: string, denied: boolean) {
  if (!isCurrentAdminSession(revision, userId)) return
  if (denied) {
    // An offline verification started before this denial must not restore the role.
    adminRoleRevision += 1
    queryClient.setQueryData<Session>(SESSION_KEY, (session) =>
      session ? { ...session, user: { ...session.user, is_admin: false } } : undefined,
    )
  }
  if (navigator.onLine) void queryClient.invalidateQueries({ queryKey: SESSION_KEY })
}

function onError(error: unknown) {
  if (error instanceof ApiError && error.status === 401 && isCurrentApiError(error))
    revokeLocalSession()
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false },
    // Only the explicit IndexedDB queue may replay user actions on reconnect.
    mutations: { networkMode: 'always' },
  },
})

async function loadSession(): Promise<Session | null> {
  const revision = sessionRevision
  const roleRevision = adminRoleRevision
  const previousOwner = offlineOwner()
  if (requiresExplicitLogin()) return null
  if (!navigator.onLine) throw new DOMException('No network connection', 'NetworkError')
  try {
    const session = await api.me()
    if (revision !== sessionRevision || requiresExplicitLogin())
      return queryClient.getQueryData<Session | null>(SESSION_KEY) ?? null
    const currentOwner = offlineOwner()
    if (currentOwner !== previousOwner && currentOwner !== session.user.id) return null
    setOfflineOwner(session.user.id)
    await discardOtherOfflineAccount(session.user.id, revision)
    if (revision !== sessionRevision || requiresExplicitLogin())
      return queryClient.getQueryData<Session | null>(SESSION_KEY) ?? null
    if (offlineOwner() && offlineOwner() !== session.user.id) return null
    const cached = queryClient.getQueryData<Session | null>(SESSION_KEY)
    if (roleRevision !== adminRoleRevision && cached?.user.id === session.user.id) {
      // Do not let a /me request started before a live denial restore the role.
      return cached
    }
    if (cached && cached.user.id !== session.user.id) accountRevision += 1
    setCsrfToken(session.csrf_token)
    return session
  } catch (error) {
    if (revision !== sessionRevision || requiresExplicitLogin())
      return queryClient.getQueryData<Session | null>(SESSION_KEY) ?? null
    if (error instanceof ApiError && error.status === 401) {
      if (offlineOwner() === previousOwner) lockOfflineSession()
      return null
    }
    throw error
  }
}

export function useSession() {
  return useQuery({
    queryKey: SESSION_KEY,
    queryFn: loadSession,
    staleTime: Infinity,
    networkMode: 'always',
  })
}

export async function verifyOfflineSession(revision: number, ownerId: string) {
  const roleRevision = adminRoleRevision
  try {
    const session = await api.me()
    if (!isCurrentSession(revision, ownerId)) return null
    if (roleRevision !== adminRoleRevision)
      return queryClient.getQueryData<Session>(SESSION_KEY)?.user ?? null
    if (session.user.id !== ownerId) {
      forgetSession()
      return null
    }
    setCsrfToken(session.csrf_token)
    queryClient.setQueryData<Session | null>(SESSION_KEY, (current) =>
      current &&
      (current.user.is_admin !== session.user.is_admin || current.csrf_token !== session.csrf_token)
        ? {
            ...current,
            csrf_token: session.csrf_token,
            user: { ...current.user, is_admin: session.user.is_admin },
          }
        : undefined,
    )
    return session.user
  } catch (error) {
    if (!isCurrentSession(revision, ownerId) || roleRevision !== adminRoleRevision) return null
    if (error instanceof ApiError && [401, 403].includes(error.status)) {
      revokeLocalSession()
      return null
    }
    throw error
  }
}

export function rememberSession(session: Session) {
  if (requiresExplicitLogin()) return
  const current = queryClient.getQueryData<Session | null>(SESSION_KEY)
  if (current && current.user.id !== session.user.id) {
    accountRevision += 1
    cancelSpeech()
  }
  sessionRevision += 1
  setCsrfToken(session.csrf_token)
  queryClient.setQueryData(SESSION_KEY, session)
}

export function forgetSession() {
  cancelSpeech()
  requireExplicitLogin()
  accountRevision += 1
  sessionRevision += 1
  setCsrfToken('')
  queryClient.cancelQueries()
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_KEY[0] })
  queryClient.setQueryData(SESSION_KEY, null)
}

async function cleanupSession(session: Session) {
  try {
    await api.logoutWithCsrf(session.csrf_token)
  } catch {
    /* The explicit-login guard remains set even if cleanup is unavailable. */
  }
}

export function logoutSession() {
  const session = queryClient.getQueryData<Session | null>(SESSION_KEY)
  forgetSession()
  return authChannel(async () => {
    if (session) await cleanupSession(session)
  })
}

type LoginResult = { kind: 'success' } | { kind: 'stale' } | { kind: 'error'; error: unknown }

export function loginSession(login: string, password: string): Promise<LoginResult> {
  // This is an explicit account switch, even if an old operation is still pending.
  forgetSession()
  const revision = sessionRevision
  return authChannel(async () => {
    if (revision !== sessionRevision) return { kind: 'stale' }
    let session: Session
    try {
      session = await api.login(login, password)
    } catch (error) {
      return { kind: revision === sessionRevision ? 'error' : 'stale', error } as LoginResult
    }
    if (revision !== sessionRevision) {
      await cleanupSession(session)
      return { kind: 'stale' }
    }
    try {
      setOfflineOwner(session.user.id)
      await discardOtherOfflineAccount(session.user.id, revision)
      if (revision !== sessionRevision || (offlineOwner() && offlineOwner() !== session.user.id)) {
        await cleanupSession(session)
        return { kind: 'stale' }
      }
      clearExplicitLogin()
    } catch (error) {
      await cleanupSession(session)
      return { kind: 'error', error }
    }
    rememberSession(session)
    return { kind: 'success' }
  })
}

type PasswordResult =
  | { kind: 'success' }
  | { kind: 'error'; error: unknown }
  | { kind: 'uncertain'; recovered: boolean }
  | { kind: 'stale' }

export function changePasswordSession(
  revision: number,
  userId: string,
  currentPassword: string,
  newPassword: string,
): Promise<PasswordResult> {
  return authChannel(async () => {
    if (!isCurrentSession(revision, userId)) return { kind: 'stale' }
    let session: Session
    try {
      session = await api.changePassword(currentPassword, newPassword)
    } catch (error) {
      const uncertain = !(error instanceof ApiError) || error.status >= 500
      if (!uncertain)
        return {
          kind: isCurrentSession(revision, userId) ? 'error' : 'stale',
          error,
        } as PasswordResult
      // A response body may have been lost after the browser accepted the new cookie.
      try {
        const current = await api.me()
        if (!isCurrentSession(revision, userId)) {
          await cleanupSession(current)
          return { kind: 'stale' }
        }
        if (current.user.id !== userId) {
          forgetSession()
          return { kind: 'uncertain', recovered: false }
        }
        rememberSession(current)
        return { kind: 'uncertain', recovered: true }
      } catch {
        if (isCurrentSession(revision, userId)) forgetSession()
        return { kind: 'uncertain', recovered: false }
      }
    }
    if (!isCurrentSession(revision, userId) || session.user.id !== userId) {
      if (isCurrentSession(revision, userId)) forgetSession()
      await cleanupSession(session)
      return { kind: 'stale' }
    }
    rememberSession(session)
    return { kind: 'success' }
  })
}
