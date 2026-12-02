import { useSyncExternalStore } from 'react'
import { NavLink, Outlet } from 'react-router'
import ui from '../components/ui.module.css'
import { isOnline, type AdminActor } from './adminAccess'
import admin from './AdminRoute.module.css'
import css from './pages.module.css'

function subscribeToConnection(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

export function AdminRoute({ suspended, ...actor }: AdminActor & { suspended: boolean }) {
  const online = useSyncExternalStore(subscribeToConnection, isOnline)
  return (
    <section className={css.stack}>
      <nav className={`${css.actions} ${admin.tabs}`} aria-label="Администрирование">
        <NavLink to="/admin/users" className={ui.button}>
          Аккаунты
        </NavLink>
        <NavLink to="/admin/words" className={ui.button}>
          Слова
        </NavLink>
      </nav>
      {online && !suspended ? (
        <Outlet context={actor} />
      ) : (
        <p role="status">Администрирование недоступно без подключения.</p>
      )}
    </section>
  )
}
