import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { ConfirmDialogHost } from './ConfirmDialog'
import { confirmAction } from './confirmDialogStore'

function Harness({ onResult }: { onResult: (confirmed: boolean) => void }) {
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void confirmAction({
            title: 'Удалить «book»?',
            message: 'Прогресс по слову тоже удалится.',
            confirmLabel: 'Удалить',
            tone: 'danger',
          }).then(onResult)
        }}
      >
        Открыть
      </button>
      <ConfirmDialogHost />
    </>
  )
}

it('renders an accessible danger confirmation and keeps keyboard focus inside until cancelled', async () => {
  const onResult = vi.fn()
  const user = userEvent.setup()
  render(<Harness onResult={onResult} />)
  const trigger = screen.getByRole('button', { name: 'Открыть' })
  await user.click(trigger)

  const modal = screen.getByRole('dialog', { name: 'Удалить «book»?' })
  expect(modal).toHaveAttribute('aria-modal', 'true')
  expect(modal).toHaveAccessibleDescription('Прогресс по слову тоже удалится.')
  const cancel = within(modal).getByRole('button', { name: 'Отмена' })
  const confirm = within(modal).getByRole('button', { name: 'Удалить' })
  expect(cancel).toHaveFocus()

  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  try {
    await user.keyboard('1')
    expect(shortcut).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', shortcut)
  }

  await user.tab()
  expect(confirm).toHaveFocus()
  await user.tab()
  expect(cancel).toHaveFocus()

  await user.keyboard('{Escape}')
  await waitFor(() => expect(onResult).toHaveBeenCalledExactlyOnceWith(false))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
})

it('resolves once when the action is confirmed', async () => {
  const onResult = vi.fn()
  const user = userEvent.setup()
  render(<Harness onResult={onResult} />)
  await user.click(screen.getByRole('button', { name: 'Открыть' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }))
  await waitFor(() => expect(onResult).toHaveBeenCalledExactlyOnceWith(true))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
