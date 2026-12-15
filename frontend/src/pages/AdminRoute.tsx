import { NavLink, Outlet } from 'react-router'
import ui from '../components/ui.module.css'
import { type AdminActor } from './adminAccess'
import admin from './AdminRoute.module.css'

export function AdminRoute({ suspended, ...actor }: AdminActor & { suspended: boolean }) {
  if (suspended)
    return (
      <p role="status" className={admin.unavailable}>
        Администрирование недоступно без подключения.
      </p>
    )

  return (
    <section className={admin.shell}>
      <nav className={admin.tabs} aria-label="Администрирование">
        <NavLink end to="/admin/users" className={ui.button}>
          Аккаунты
        </NavLink>
        <NavLink end to="/admin/words" className={ui.button}>
          Слова
        </NavLink>
        <NavLink end to="/admin/tags" className={ui.button}>
          Теги
        </NavLink>
        <NavLink end to="/admin/training" className={ui.button}>
          Тренировки
        </NavLink>
      </nav>
      <Outlet context={actor} />
    </section>
  )
}
