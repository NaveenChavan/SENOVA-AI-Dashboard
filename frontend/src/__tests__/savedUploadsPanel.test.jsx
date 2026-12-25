import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import SavedUploadsPanel, {
  formatSavedDate,
  formatStorageBytes,
} from '../components/upload/SavedUploadsPanel'

const MiB = 1024 * 1024
const USAGE = { used_bytes: 5 * MiB, limit_bytes: 25 * MiB, file_count: 2 }
const UPLOADS = [
  {
    file_id: 'a'.repeat(32),
    filename: 'shop-export.csv',
    ext: '.csv',
    size_bytes: 5 * MiB,
    uploaded_at: 1798181824,
    has_mapping: true,
  },
  {
    file_id: 'b'.repeat(32),
    filename: 'diwali-sales.xlsx',
    ext: '.xlsx',
    size_bytes: 12 * 1024,
    uploaded_at: 1798095424,
    has_mapping: true,
  },
]

describe('SavedUploadsPanel', () => {
  it('renders nothing in local-only mode (no durable storage configured)', () => {
    const { container } = render(
      <SavedUploadsPanel uploads={[]} usage={null} cloudEnabled={false} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('shows a loading line while the saved uploads request is in flight', () => {
    render(<SavedUploadsPanel uploads={[]} usage={null} cloudEnabled loading />)
    expect(screen.getByRole('status').textContent).toMatch(/loading saved uploads/i)
    expect(screen.queryByText(/no saved uploads yet/i)).toBeNull()
  })

  it('lists saved uploads with size, date and quota usage', () => {
    render(
      <SavedUploadsPanel
        uploads={UPLOADS}
        usage={USAGE}
        cloudEnabled
        onOpen={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    expect(screen.getByRole('heading', { name: /saved uploads/i })).toBeTruthy()
    expect(screen.getByText('shop-export.csv')).toBeTruthy()
    expect(screen.getByText('diwali-sales.xlsx')).toBeTruthy()
    expect(screen.getByText(/5 MB ·/)).toBeTruthy()

    expect(screen.getByTestId('storage-usage-label').textContent).toBe('5 MB of 25 MB')
    const bar = screen.getByRole('progressbar', { name: /storage used/i })
    expect(bar.getAttribute('aria-valuenow')).toBe('20')
    expect(bar.getAttribute('aria-valuetext')).toBe('5 MB of 25 MB used')
    expect(screen.getByText(/nothing is removed automatically/i)).toBeTruthy()
  })

  it('warns when storage is almost full or full', () => {
    const { rerender } = render(
      <SavedUploadsPanel
        uploads={[]}
        usage={{ used_bytes: 20 * MiB, limit_bytes: 25 * MiB, file_count: 1 }}
        cloudEnabled
      />,
    )
    expect(screen.getByText(/almost full/i)).toBeTruthy()

    rerender(
      <SavedUploadsPanel
        uploads={[]}
        usage={{ used_bytes: 25 * MiB, limit_bytes: 25 * MiB, file_count: 1 }}
        cloudEnabled
      />,
    )
    expect(screen.getByText(/storage is full/i)).toBeTruthy()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100')
  })

  it('opens an upload by file id', () => {
    const onOpen = vi.fn()
    render(<SavedUploadsPanel uploads={UPLOADS} usage={USAGE} cloudEnabled onOpen={onOpen} />)

    const firstRow = screen.getByText('shop-export.csv').closest('li')
    fireEvent.click(within(firstRow).getByRole('button', { name: /^open$/i }))
    expect(onOpen).toHaveBeenCalledWith(UPLOADS[0].file_id)
  })

  it('asks for inline confirmation before deleting, and Keep cancels it', () => {
    const onDelete = vi.fn()
    render(<SavedUploadsPanel uploads={UPLOADS} usage={USAGE} cloudEnabled onDelete={onDelete} />)

    fireEvent.click(screen.getByRole('button', { name: /^delete shop-export\.csv$/i }))
    expect(onDelete).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /^keep$/i })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^keep$/i }))
    expect(screen.queryByRole('button', { name: /^keep$/i })).toBeNull()
    const firstRow = screen.getByText('shop-export.csv').closest('li')
    expect(within(firstRow).getByRole('button', { name: /^open$/i })).toBeTruthy()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('calls onDelete only after the confirmation, then closes the confirm state', async () => {
    const onDelete = vi.fn().mockResolvedValue({ message: 'Upload deleted.' })
    render(<SavedUploadsPanel uploads={UPLOADS} usage={USAGE} cloudEnabled onDelete={onDelete} />)

    fireEvent.click(screen.getByRole('button', { name: /^delete shop-export\.csv$/i }))
    fireEvent.click(screen.getByRole('button', { name: /permanently delete shop-export\.csv/i }))

    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(UPLOADS[0].file_id))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^keep$/i })).toBeNull())
  })

  it('recovers the row controls when deletion fails, so the user can retry', async () => {
    const onDelete = vi.fn().mockRejectedValue(new Error('offline'))
    render(
      <SavedUploadsPanel
        uploads={UPLOADS}
        usage={USAGE}
        cloudEnabled
        onDelete={onDelete}
        error="Could not delete this upload. Please try again."
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^delete shop-export\.csv$/i }))
    fireEvent.click(screen.getByRole('button', { name: /permanently delete shop-export\.csv/i }))

    await waitFor(() => expect(onDelete).toHaveBeenCalled())
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^delete shop-export\.csv$/i })).toBeTruthy(),
    )
    expect(screen.getByRole('alert').textContent).toMatch(/could not delete this upload/i)
  })

  it('shows an empty state and offers retry when loading failed', () => {
    const onRetry = vi.fn()
    render(
      <SavedUploadsPanel
        uploads={[]}
        usage={null}
        cloudEnabled={false}
        error="Saved uploads are temporarily unavailable."
        onRetry={onRetry}
      />,
    )

    expect(screen.getByRole('alert').textContent).toMatch(/temporarily unavailable/i)
    expect(screen.queryByText(/no saved uploads yet/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }))
    expect(onRetry).toHaveBeenCalled()
  })

  it('shows an empty state when there are no saved uploads yet', () => {
    render(<SavedUploadsPanel uploads={[]} usage={USAGE} cloudEnabled />)
    expect(screen.getByText(/no saved uploads yet/i)).toBeTruthy()
  })
})

describe('storage formatting helpers', () => {
  it('formats bytes compactly and exactly at the 25 MiB limit', () => {
    expect(formatStorageBytes(0)).toBe('0 B')
    expect(formatStorageBytes(512)).toBe('512 B')
    expect(formatStorageBytes(12 * 1024)).toBe('12 KB')
    expect(formatStorageBytes(5 * MiB)).toBe('5 MB')
    expect(formatStorageBytes(25 * MiB)).toBe('25 MB')
    expect(formatStorageBytes(1.5 * MiB)).toBe('1.5 MB')
  })

  it('formats saved timestamps and tolerates missing values', () => {
    expect(formatSavedDate(0)).toBe('')
    expect(formatSavedDate(undefined)).toBe('')
    expect(formatSavedDate(1798181824)).not.toBe('')
  })
})
