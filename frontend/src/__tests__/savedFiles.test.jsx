import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { HelmetProvider } from 'react-helmet-async'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import SavedFiles from '../pages/SavedFiles'
import useSalesStore from '../store/useSalesStore'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}))

const MiB = 1024 * 1024
const USAGE = { used_bytes: 5 * MiB, limit_bytes: 25 * MiB, file_count: 2 }
const CSV_ID = 'a'.repeat(32)
const XLSX_ID = 'b'.repeat(32)
const SAVED_UPLOADS = [
  {
    file_id: CSV_ID,
    filename: 'shop-export.csv',
    ext: '.csv',
    size_bytes: 5 * MiB,
    uploaded_at: 1798181824,
    has_mapping: true,
  },
  {
    file_id: XLSX_ID,
    filename: 'diwali-sales.xlsx',
    ext: '.xlsx',
    size_bytes: 12 * 1024,
    uploaded_at: 1798095424,
    has_mapping: true,
  },
]

function seedStore(overrides = {}) {
  const actions = {
    fetchSavedUploads: vi.fn().mockResolvedValue(null),
    deleteSavedUpload: vi.fn().mockResolvedValue({}),
    downloadSavedUpload: vi.fn().mockResolvedValue(new Blob(['item,amount\nKurta,1200'])),
  }
  useSalesStore.setState({
    savedUploads: SAVED_UPLOADS,
    storageUsage: USAGE,
    savedUploadsLoading: false,
    savedUploadsError: null,
    cloudStorageEnabled: true,
    ...actions,
    ...overrides,
  })
  return { ...actions, ...overrides }
}

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>
}

function renderFiles() {
  return render(
    <HelmetProvider>
      <MemoryRouter initialEntries={['/files']}>
        <Routes>
          <Route path="/files" element={<SavedFiles />} />
          <Route path="/dashboard" element={<LocationProbe />} />
          <Route path="/upload" element={<div>Upload page</div>} />
        </Routes>
      </MemoryRouter>
    </HelmetProvider>,
  )
}

function visibleFilenames() {
  return screen
    .getAllByRole('listitem')
    .map((item) => within(item).getAllByText(/shop-export\.csv|diwali-sales\.xlsx/)[0]?.textContent)
}

describe('SavedFiles page', () => {
  beforeAll(() => {
    URL.createObjectURL = vi.fn(() => 'blob:mock')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  beforeEach(() => {
    vi.clearAllMocks()
    URL.createObjectURL.mockClear()
    URL.revokeObjectURL.mockClear()
  })

  it('lists saved files with quota, search and sort controls', () => {
    const { fetchSavedUploads } = seedStore()
    renderFiles()

    expect(screen.getByRole('heading', { name: 'Saved files' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Files in your account' })).toBeTruthy()
    expect(screen.getByTestId('storage-usage-label').textContent).toBe('5 MB of 25 MB')
    expect(screen.getByRole('searchbox', { name: /search saved files/i })).toBeTruthy()
    expect(screen.getByLabelText(/sort saved files/i)).toBeTruthy()
    expect(visibleFilenames()).toEqual(['shop-export.csv', 'diwali-sales.xlsx'])
    expect(fetchSavedUploads).toHaveBeenCalled()
  })

  it('filters by filename or type and shows a no-match state with Clear', () => {
    seedStore()
    renderFiles()

    const search = screen.getByRole('searchbox', { name: /search saved files/i })
    fireEvent.change(search, { target: { value: 'XLSX' } })

    expect(visibleFilenames()).toEqual(['diwali-sales.xlsx'])
    expect(screen.getByText(/showing 1 of 2 files matching/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))
    expect(visibleFilenames()).toEqual(['shop-export.csv', 'diwali-sales.xlsx'])

    fireEvent.change(search, { target: { value: 'zzz-no-match' } })
    expect(screen.queryByText('shop-export.csv')).toBeNull()
    expect(screen.getByText(/no saved files match “zzz-no-match”/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))
    expect(visibleFilenames()).toEqual(['shop-export.csv', 'diwali-sales.xlsx'])
  })

  it('sorts by name, largest size and oldest upload', () => {
    seedStore()
    renderFiles()
    const sort = screen.getByLabelText(/sort saved files/i)

    fireEvent.change(sort, { target: { value: 'name' } })
    expect(visibleFilenames()).toEqual(['diwali-sales.xlsx', 'shop-export.csv'])

    fireEvent.change(sort, { target: { value: 'size' } })
    expect(visibleFilenames()).toEqual(['shop-export.csv', 'diwali-sales.xlsx'])

    fireEvent.change(sort, { target: { value: 'oldest' } })
    expect(visibleFilenames()).toEqual(['diwali-sales.xlsx', 'shop-export.csv'])
  })

  it('downloads the original file and opens a file in the dashboard', async () => {
    const { downloadSavedUpload } = seedStore()
    renderFiles()

    fireEvent.click(screen.getByRole('button', { name: /download diwali-sales\.xlsx/i }))
    await waitFor(() => expect(downloadSavedUpload).toHaveBeenCalledWith(XLSX_ID))
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled())

    const csvRow = screen.getByText('shop-export.csv').closest('li')
    fireEvent.click(within(csvRow).getByRole('button', { name: /^open$/i }))
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe(`/dashboard?fileId=${CSV_ID}`),
    )
  })

  it('explains when cloud storage is disabled on the backend', async () => {
    seedStore({
      savedUploads: [],
      storageUsage: { used_bytes: 0, limit_bytes: 25 * MiB, file_count: 0 },
      cloudStorageEnabled: false,
    })
    renderFiles()

    expect(await screen.findByText('Cloud storage is not enabled')).toBeTruthy()
    expect(screen.getByRole('link', { name: /go to upload/i }).getAttribute('href')).toBe('/upload')
  })
})
