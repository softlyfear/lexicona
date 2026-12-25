import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

export function dialog() {
  return screen.getByRole('dialog')
}

export async function acceptDialog(label: string) {
  await userEvent.click(within(dialog()).getByRole('button', { name: label }))
}

export async function cancelDialog() {
  await userEvent.click(within(dialog()).getByRole('button', { name: 'Отмена' }))
}
