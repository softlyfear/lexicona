import { isIos, isStandalone, requestInstall, useInstallState } from '../install'
import ui from './ui.module.css'
import css from './InstallSettings.module.css'

export function InstallSettings() {
  const { prompt, installed } = useInstallState()
  if (installed || isStandalone() || (!prompt && !isIos())) return null
  return (
    <section className={css.panel} aria-labelledby="install-heading">
      <div className={css.copy}>
        <h3 id="install-heading" className={css.title}>
          Установка
        </h3>
        <p className={ui.muted}>
          {prompt
            ? 'Добавить Lexicona на экран этого устройства.'
            : 'В Safari нажмите «Поделиться», затем «На экран Домой».'}
        </p>
      </div>
      {prompt && (
        <button
          type="button"
          className={ui.primary}
          onClick={() => void requestInstall().catch(() => undefined)}
        >
          Установить
        </button>
      )}
    </section>
  )
}
