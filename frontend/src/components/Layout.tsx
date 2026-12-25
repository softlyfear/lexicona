import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { NavLink, Outlet, useLocation, useMatch } from 'react-router'
import { bindSpeechSync, cancelTrainingSync, speechFromAccount } from '../accountPreferences'
import { confirmDraftLeave, isDraftDirty, useDraftNavigationGuard } from '../drafts'
import {
  cancelSpeech,
  ensureServerVoices,
  setSpeechAccountPublisher,
  setSpeechOwner,
  useSpeech,
} from '../speech'
import { type User } from '../api'
import { logoutSession } from '../session'
import css from './Layout.module.css'
import ui from './ui.module.css'

const LINKS = [
  { to: '/', label: 'Словарь', icon: 'book' },
  { to: '/training', label: 'Тренировка', mobileLabel: 'Практика', icon: 'practice' },
  { to: '/statistics', label: 'Статистика', icon: 'chart' },
  { to: '/sounds', label: 'Звуки', icon: 'sound' },
  { to: '/settings', label: 'Настройки', icon: 'settings' },
] as const

// Keep the accessible name and its visible label in sync with the nav breakpoint.
const DESKTOP_NAV = '(min-width: 720px)'
function subscribeToDesktopNav(onChange: () => void) {
  const media = window.matchMedia?.(DESKTOP_NAV)
  media?.addEventListener?.('change', onChange)
  return () => media?.removeEventListener?.('change', onChange)
}

function isDesktopNav() {
  return window.matchMedia?.(DESKTOP_NAV).matches ?? true
}

export function Layout({
  user,
  onLogout = logoutSession,
  adminAvailable = true,
}: {
  user: User
  onLogout?: () => Promise<void>
  adminAvailable?: boolean
}) {
  const location = useLocation()
  const guardNavigation = useDraftNavigationGuard()
  const { pathname } = location
  const desktopNav = useSyncExternalStore(subscribeToDesktopNav, isDesktopNav)
  const manualAdmin = Boolean(useMatch('/admin/*'))
  const mainRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0
  }, [pathname])
  // Another section opens the dictionary at `/`. While it is already open, these links
  // keep the current filters instead of dropping them.
  const dictionaryTo = pathname === '/' ? `/${location.search}` : '/'
  // The router remounts this tree per account. Keep the first speech document so a
  // later save cannot reload the controls from a response that is already stale.
  const [accountSpeech] = useState(() => speechFromAccount(user.preferences?.speech))
  useEffect(() => {
    const sync = bindSpeechSync(user.id)
    setSpeechAccountPublisher((ownerId, preferences) => {
      if (ownerId === user.id) sync.publish(preferences)
    })
    setSpeechOwner(user.id, { speech: accountSpeech, deferServerVoices: true })
    const hide = () => {
      if (document.hidden) cancelSpeech()
    }
    document.addEventListener('visibilitychange', hide)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      sync.stop()
      cancelTrainingSync()
      setSpeechAccountPublisher(null)
      setSpeechOwner(null)
    }
  }, [user.id, accountSpeech])
  useEffect(() => {
    if (!manualAdmin) ensureServerVoices()
  }, [manualAdmin, user.id])
  useEffect(() => () => cancelSpeech(), [pathname])
  return (
    <div className={css.shell}>
      <header className={css.header}>
        <div className={css.bar}>
          <NavLink to={dictionaryTo} className={css.brand} onClick={guardNavigation}>
            Lexicona
          </NavLink>
          <nav className={css.nav} aria-label="Разделы">
            {LINKS.map((link) => (
              <NavLink
                key={link.to}
                to={link.to === '/' ? dictionaryTo : link.to}
                end
                className={({ isActive }) => (isActive ? css.active : css.link)}
                onClick={guardNavigation}
              >
                <SectionIcon name={link.icon} />
                <span className={css.navLabel}>
                  {!desktopNav && 'mobileLabel' in link ? link.mobileLabel : link.label}
                </span>
              </NavLink>
            ))}
          </nav>
          <div className={css.user}>
            {user.is_admin && adminAvailable && (
              <NavLink
                to="/admin/users"
                className={({ isActive }) => `${isActive ? css.active : css.link} ${css.adminLink}`}
                onClick={guardNavigation}
              >
                Пользователи
              </NavLink>
            )}
            <NavLink
              to="/account"
              className={({ isActive }) => (isActive ? css.active : css.link)}
              onClick={guardNavigation}
            >
              {user.login}
            </NavLink>
            <button
              type="button"
              className={`${ui.ghost} ${css.logout}`}
              onClick={() => {
                if (!isDraftDirty()) {
                  void onLogout()
                  return
                }
                void confirmDraftLeave().then((leave) => {
                  if (leave) void onLogout()
                })
              }}
            >
              <SectionIcon name="logout" />
              <span className={css.logoutText}>Выйти</span>
            </button>
          </div>
        </div>
        {!manualAdmin && pathname !== '/settings' && <SpeechNotice />}
      </header>
      <main ref={mainRef} className={css.main}>
        <Outlet />
      </main>
    </div>
  )
}

function SpeechNotice() {
  const { notice } = useSpeech()
  return notice ? (
    <div className={css.speechStatus}>
      <p role="status">{notice}</p>
    </div>
  ) : null
}

function SectionIcon({ name }: { name: (typeof LINKS)[number]['icon'] | 'logout' }) {
  const className = name === 'logout' ? css.logoutIcon : css.navIcon
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths(name)}
    </svg>
  )
}

function paths(name: (typeof LINKS)[number]['icon'] | 'logout'): ReactNode {
  if (name === 'book')
    return (
      <>
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5Z" />
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 8H20" />
      </>
    )
  if (name === 'practice')
    return (
      <>
        <rect x="4" y="3.5" width="16" height="17" rx="2" />
        <path d="m8.5 12 2.4 2.4 4.6-5" />
      </>
    )
  if (name === 'chart')
    return (
      <>
        <path d="M4 19V5" />
        <path d="M4 19h16" />
        <path d="M8 16v-4" />
        <path d="M12 16V8" />
        <path d="M16 16v-6" />
      </>
    )
  if (name === 'sound')
    return (
      <>
        <path d="M11 5 6 9H3v6h3l5 4V5Z" />
        <path d="M15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12" />
      </>
    )
  if (name === 'settings')
    return (
      <>
        <path d="M4 7h16" />
        <path d="M4 12h16" />
        <path d="M4 17h16" />
        <circle cx="8" cy="7" r="1.7" fill="currentColor" stroke="none" />
        <circle cx="15" cy="12" r="1.7" fill="currentColor" stroke="none" />
        <circle cx="10" cy="17" r="1.7" fill="currentColor" stroke="none" />
      </>
    )
  return (
    <>
      <path d="M10 7V5.5A1.5 1.5 0 0 1 11.5 4H20v16h-8.5A1.5 1.5 0 0 1 10 18.5V17" />
      <path d="M14 12H3" />
      <path d="m6 9-3 3 3 3" />
    </>
  )
}
