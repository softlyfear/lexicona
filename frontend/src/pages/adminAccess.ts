import { useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useOutletContext } from 'react-router'
import { ApiError, getApiSessionGeneration, isCurrentApiError } from '../api'
import { isCurrentAdminSession, refreshAdminSession, revokeLocalSession } from '../session'

export const ADMIN_REVALIDATE_MS = 30_000

export const adminReadOptions = {
  gcTime: 0,
  networkMode: 'always',
  refetchOnReconnect: false,
  retry: false,
} as const

export type AdminActor = { userId: string; revision: number; sessionGeneration: number }

export const isOnline = () => navigator.onLine

function subscribeToConnection(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

export function useAdminConnection() {
  return useSyncExternalStore(subscribeToConnection, isOnline)
}

export function isCurrentAdminActor({ revision, userId, sessionGeneration }: AdminActor) {
  return sessionGeneration === getApiSessionGeneration() && isCurrentAdminSession(revision, userId)
}

export function useAdminActor() {
  return useOutletContext<AdminActor>()
}

// Reads are abortable; a sent write may still commit after this view has been discarded.
export function useAdminScope(
  area: 'admin-users' | 'admin-words' | 'admin-preferences' | 'admin-tags' | 'admin-training',
) {
  const actor = useAdminActor()
  const { revision, userId, sessionGeneration } = actor
  const scopeId = useId()
  const lifetime = useRef({ active: true, generation: 0 })
  useLayoutEffect(() => {
    const mounted = lifetime.current
    mounted.active = true
    return () => {
      mounted.active = false
      mounted.generation++
    }
  }, [])

  function current(started: number, signal?: AbortSignal) {
    return (
      lifetime.current.active &&
      started === lifetime.current.generation &&
      !signal?.aborted &&
      isOnline() &&
      isCurrentAdminActor(actor)
    )
  }

  async function run<T>(request: () => Promise<T>, signal?: AbortSignal) {
    const started = lifetime.current.generation
    const check = () => {
      if (!current(started, signal)) throw new DOMException('Admin view changed', 'AbortError')
    }
    check()
    try {
      const result = await request()
      check()
      return result
    } catch (error) {
      check()
      if (error instanceof ApiError && isCurrentApiError(error)) {
        if (error.status === 401) revokeLocalSession()
        if (error.status === 403 && error.message === 'admin_required')
          refreshAdminSession(revision, userId, true)
        if (error.status === 403 && error.message === 'csrf_failed')
          refreshAdminSession(revision, userId, false)
      }
      throw error
    }
  }

  return {
    run,
    current: () => current(lifetime.current.generation),
    key: [area, userId, revision, sessionGeneration, scopeId],
  }
}
