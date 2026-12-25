import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HelmetProvider } from 'react-helmet-async'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Profile from '../pages/Profile'
import useSalesStore from '../store/useSalesStore'
import {
  sendEmailPasswordReset,
  signOut,
  updateUserDisplayName,
} from '../services/firebase'

let mockUser = null

vi.mock('../services/firebase', () => ({
  auth: {
    get currentUser() {
      return mockUser
    },
  },
  updateUserDisplayName: vi.fn(),
  sendEmailPasswordReset: vi.fn(),
  signOut: vi.fn(),
  deleteCurrentAccount: vi.fn(),
}))

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}))

const MiB = 1024 * 1024
const USAGE = { used_bytes: 5 * MiB, limit_bytes: 25 * MiB, file_count: 1 }
const SAVED_UPLOAD = {
  file_id: 'a'.repeat(32),
  filename: 'shop-export.csv',
  ext: '.csv',
  size_bytes: 5 * MiB,
  uploaded_at: 1798181824,
  has_mapping: true,
}

const EMAIL_USER = {
  uid: 'user-1',
  displayName: 'Naveen',
  email: 'owner@shop.test',
  emailVerified: true,
  providerData: [{ providerId: 'password' }],
  metadata: {
    creationTime: 'Mon, 01 Jan 2024 10:00:00 GMT',
    lastSignInTime: 'Tue, 02 Jan 2024 11:00:00 GMT',
  },
}

const GOOGLE_USER = {
  ...EMAIL_USER,
  displayName: 'Naveen G',
  email: 'owner@gmail.test',
  providerData: [{ providerId: 'google.com' }],
  metadata: { creationTime: 'Mon, 01 Jan 2024 10:00:00 GMT', lastSignInTime: 'Tue, 02 Jan 2024 11:00:00 GMT' },
}

function seedStore(overrides = {}) {
  const fetchSavedUploads = vi.fn().mockResolvedValue(null)
  useSalesStore.setState({
    savedUploads: [SAVED_UPLOAD],
    storageUsage: USAGE,
    savedUploadsLoading: false,
    savedUploadsError: null,
    cloudStorageEnabled: true,
    fetchSavedUploads,
    deleteSavedUpload: vi.fn().mockResolvedValue({}),
    downloadSavedUpload: vi.fn().mockResolvedValue(new Blob(['csv'])),
    ...overrides,
  })
  return { fetchSavedUploads }
}

function renderProfile() {
  return render(
    <HelmetProvider>
      <MemoryRouter initialEntries={['/profile']}>
        <Routes>
          <Route path="/profile" element={<Profile />} />
          <Route path="/login" element={<div>Login screen</div>} />
        </Routes>
      </MemoryRouter>
    </HelmetProvider>,
  )
}

describe('Profile page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUser = EMAIL_USER
  })

  it('shows identity, provider badges, storage usage and recent saved files', () => {
    const { fetchSavedUploads } = seedStore()
    renderProfile()

    expect(screen.getByRole('heading', { name: 'Profile & account' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Naveen' })).toBeTruthy()
    expect(screen.getAllByText('owner@shop.test').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Email & password').length).toBeGreaterThan(0)
    expect(screen.getByText('Email verified')).toBeTruthy()
    expect(screen.getByTestId('storage-usage-label').textContent).toBe('5 MB of 25 MB')
    expect(screen.getByRole('heading', { name: 'Recent saved files' })).toBeTruthy()
    expect(screen.getByText('shop-export.csv')).toBeTruthy()
    expect(screen.getByRole('link', { name: /open saved files/i }).getAttribute('href')).toBe('/files')
    expect(screen.getByRole('link', { name: /upload a new file/i }).getAttribute('href')).toBe('/upload')
    expect(fetchSavedUploads).toHaveBeenCalled()
  })

  it('saves a new display name and disables saving while unchanged', async () => {
    seedStore()
    updateUserDisplayName.mockResolvedValueOnce('Naveen K')
    renderProfile()

    const input = screen.getByLabelText(/display name/i)
    const save = screen.getByRole('button', { name: /save name/i })
    expect(save.disabled).toBe(true)

    fireEvent.change(input, { target: { value: '  Naveen   K  ' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)

    await waitFor(() => expect(updateUserDisplayName).toHaveBeenCalledWith('Naveen K'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Naveen K' })).toBeTruthy())
    expect(screen.getByRole('status').textContent).toMatch(/display name saved/i)
    expect(screen.getByRole('button', { name: /save name/i }).disabled).toBe(true)
  })

  it('sends a password reset email for email/password accounts', async () => {
    seedStore()
    sendEmailPasswordReset.mockResolvedValueOnce(undefined)
    renderProfile()

    fireEvent.click(screen.getByRole('button', { name: /send reset email/i }))

    await waitFor(() => expect(sendEmailPasswordReset).toHaveBeenCalledWith('owner@shop.test'))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/password reset link sent/i))
  })

  it('explains Google-managed security instead of offering a password reset', () => {
    mockUser = GOOGLE_USER
    seedStore()
    renderProfile()

    expect(screen.getByText('Verified with Google')).toBeTruthy()
    expect(screen.getByText(/you sign in with google/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /send reset email/i })).toBeNull()
  })

  it('opens account deletion confirmation and signs out through Firebase', async () => {
    seedStore()
    signOut.mockResolvedValueOnce(undefined)
    renderProfile()

    fireEvent.click(screen.getByRole('button', { name: /^delete account$/i }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('heading', { name: /delete your account/i })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: /^sign out$/i }))
    await waitFor(() => expect(signOut).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText('Login screen')).toBeTruthy())
  })
})
