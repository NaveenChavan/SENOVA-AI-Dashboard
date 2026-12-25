import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import DeleteAccountDialog from '../components/common/DeleteAccountDialog'
import { deleteCurrentAccount } from '../services/firebase'
import api from '../services/api'

vi.mock('../services/firebase', () => ({
  deleteCurrentAccount: vi.fn(),
}))

vi.mock('../services/api', () => ({
  default: {
    delete: vi.fn(),
  },
}))

async function confirmDelete() {
  render(
    <DeleteAccountDialog
      open
      isGoogleAccount
      accountEmail="owner@shop.test"
      onClose={vi.fn()}
    />,
  )
  fireEvent.change(screen.getByLabelText(/type delete to confirm/i), {
    target: { value: 'DELETE' },
  })
  fireEvent.click(screen.getByRole('button', { name: /delete permanently/i }))
}

describe('DeleteAccountDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('wipes saved uploads after re-auth and before Firebase account deletion via beforeDelete', async () => {
    const order = []
    deleteCurrentAccount.mockImplementationOnce(async (_password, options) => {
      order.push('reauthenticated')
      expect(typeof options.beforeDelete).toBe('function')
      await options.beforeDelete()
      order.push('deleteUser')
    })
    api.delete.mockImplementationOnce(async (url) => {
      order.push(`api:${url}`)
      return { data: { message: 'All saved data deleted.', deleted_uploads: 2 } }
    })

    await confirmDelete()

    await waitFor(() => expect(deleteCurrentAccount).toHaveBeenCalledTimes(1))
    // Google accounts re-auth with a popup, so no password is passed.
    expect(deleteCurrentAccount.mock.calls[0][0]).toBeUndefined()
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/uploads/account'))
    expect(order).toEqual(['reauthenticated', 'api:/uploads/account', 'deleteUser'])
  })

  it('shows the backend explanation and keeps the dialog usable when storage cleanup fails', async () => {
    deleteCurrentAccount.mockImplementationOnce(async (_password, options) => {
      await options.beforeDelete()
    })
    api.delete.mockRejectedValueOnce({
      response: {
        status: 502,
        data: {
          detail:
            'Could not clear saved uploads before deleting your account. Please try again.',
        },
      },
    })

    await confirmDelete()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/could not clear saved uploads before deleting your account/i)
    // Loading is reset so the user can retry.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /delete permanently/i }).disabled).toBe(false),
    )
  })

  it('falls back to a clear message when the cleanup request has no server detail', async () => {
    deleteCurrentAccount.mockImplementationOnce(async (_password, options) => {
      await options.beforeDelete()
    })
    api.delete.mockRejectedValueOnce(new Error('Network Error'))

    await confirmDelete()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/could not delete your saved uploads\. please try again\./i)
  })
})
