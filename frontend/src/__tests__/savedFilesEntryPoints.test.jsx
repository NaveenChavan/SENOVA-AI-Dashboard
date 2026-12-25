import { render, screen, within } from '@testing-library/react'
import { HelmetProvider } from 'react-helmet-async'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Dashboard from '../pages/Dashboard'
import Upload from '../pages/Upload'
import useSalesStore from '../store/useSalesStore'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}))

const MiB = 1024 * 1024
const USAGE = { used_bytes: 21 * MiB, limit_bytes: 25 * MiB, file_count: 5 }
const SAVED_UPLOAD = {
  file_id: 'a'.repeat(32),
  filename: 'diwali-sales-2026.xlsx',
  ext: '.xlsx',
  size_bytes: 3 * MiB,
  uploaded_at: 1798181824,
  has_mapping: true,
}

function seedStore(overrides = {}) {
  const fetchAiCapabilities = vi.fn().mockResolvedValue(null)
  const fetchSavedUploads = vi.fn().mockResolvedValue(null)
  useSalesStore.setState({
    mappingPreview: null,
    mappingWarnings: [],
    pendingMapping: null,
    isLoading: false,
    error: null,
    uploadErrors: [],
    validationMessage: '',
    aiAvailable: false,
    aiCapabilitiesLoading: false,
    aiConsentAnswer: true,
    aiConsent: true,
    pipelineTimings: null,
    savedUploads: [SAVED_UPLOAD],
    storageUsage: USAGE,
    savedUploadsLoading: false,
    savedUploadsError: null,
    cloudStorageEnabled: true,
    fileId: null,
    filename: '',
    data: null,
    fetchAiCapabilities,
    fetchSavedUploads,
    ...overrides,
  })
  return { fetchAiCapabilities, fetchSavedUploads }
}

function renderAt(path, element) {
  return render(
    <HelmetProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={path} element={element} />
        </Routes>
      </MemoryRouter>
    </HelmetProvider>,
  )
}

describe('Saved files single-home entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Upload shows one compact quota strip linking to /files instead of a file list', () => {
    seedStore()
    renderAt('/upload', <Upload />)

    const link = screen.getByRole('link', { name: /view saved files and storage usage/i })
    expect(link.getAttribute('href')).toBe('/files')
    expect(within(link).getByText('Saved files')).toBeTruthy()
    expect(within(link).getByText('5 files')).toBeTruthy()
    expect(within(link).getByText('21 MB of 25 MB')).toBeTruthy()
    expect(within(link).getByText('Almost full')).toBeTruthy()

    // No duplicate file rows or file actions on the upload screen.
    expect(screen.queryByText('diwali-sales-2026.xlsx')).toBeNull()
    expect(screen.queryByRole('button', { name: /^open$/i })).toBeNull()
    expect(screen.queryByTestId('saved-uploads-panel')).toBeNull()
  })

  it('Upload hides the strip when durable storage is disabled and empty', () => {
    seedStore({
      savedUploads: [],
      storageUsage: { used_bytes: 0, limit_bytes: 25 * MiB, file_count: 0 },
      cloudStorageEnabled: false,
    })
    renderAt('/upload', <Upload />)

    expect(screen.queryByRole('link', { name: /view saved files and storage usage/i })).toBeNull()
  })

  it('Upload points to /files to retry when saved files failed to load', () => {
    seedStore({
      savedUploads: [],
      storageUsage: null,
      cloudStorageEnabled: false,
      savedUploadsError: 'Storage is temporarily unavailable.',
    })
    renderAt('/upload', <Upload />)

    const link = screen.getByRole('link', { name: /view saved files and storage usage/i })
    expect(within(link).getByText(/could not load saved files/i)).toBeTruthy()
  })

  it('Dashboard no-file state offers Upload and Saved files without embedding the list', () => {
    seedStore()
    renderAt('/dashboard', <Dashboard />)

    expect(screen.getByText('No analytics open yet')).toBeTruthy()
    expect(screen.getByRole('link', { name: /upload a file/i }).getAttribute('href')).toBe('/upload')
    expect(screen.getByRole('link', { name: /^saved files$/i }).getAttribute('href')).toBe('/files')

    expect(screen.queryByText('diwali-sales-2026.xlsx')).toBeNull()
    expect(screen.queryByRole('button', { name: /^open$/i })).toBeNull()
    expect(screen.queryByTestId('saved-uploads-panel')).toBeNull()
  })
})
