import { useOutletContext } from 'react-router'
import { ApiError, getApiSessionGeneration } from '../api'
import { isCurrentAdminSession } from '../session'

export const ADMIN_REVALIDATE_MS = 30_000

export type AdminActor = { userId: string; revision: number; sessionGeneration: number }

export const isOnline = () => navigator.onLine

export function isCurrentAdminActor({ revision, userId, sessionGeneration }: AdminActor) {
  return sessionGeneration === getApiSessionGeneration() && isCurrentAdminSession(revision, userId)
}

export function checkAdminAccess(actor: AdminActor) {
  if (!isOnline()) throw new DOMException('No network connection', 'NetworkError')
  if (!isCurrentAdminActor(actor)) throw new ApiError(403, 'admin_required')
}

export function useAdminActor() {
  return useOutletContext<AdminActor>()
}
