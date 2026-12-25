import { beforeEach, describe, expect, it, vi } from 'vitest'

import api from '../services/api'
import useSalesStore from '../store/useSalesStore'

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}))

const MiB = 1024 * 1024
const FILE_ID = 'a'.repeat(32)
const OTHER_ID = 'b'.repeat(32)
const LIMIT = 25 * MiB

const LISTING = {
  uploads: [
    {
      file_id: FILE_ID,
      filename: 'shop-export.csv',
      ext: '.csv',
      size_bytes: 5 * MiB,
      uploaded_at: 1798181824,
      has_mapping: true,
    },
    {
      file_id: OTHER_ID,
      filename: 'old.xlsx',
      ext: '.xlsx',
      size_bytes: MiB,
      uploaded_at: 1798095424,
      has_mapping: true,
    },
  ],
  usage: { used_bytes: 6 * MiB, limit_bytes: LIMIT, file_count: 2 },
  cloud_enabled: true,
}

function resetStore() {
  useSalesStore.setState({
    fileId: null,
    filename: '',
    data: null,
    error: null,
    uploadErrors: [],
    validationMessage: '',
    isLoading: false,
    mappingPreview: null,
    savedUploads: [],
    storageUsage: null,
    savedUploadsLoading: false,
    savedUploadsError: null,
    cloudStorageEnabled: false,
  })
}

describe('saved uploads store actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStore()
  })

  it('fetches saved uploads and exposes quota + cloud availability', async () => {
    api.get.mockResolvedValueOnce({ data: LISTING })

    const result = await useSalesStore.getState().fetchSavedUploads()

    expect(api.get).toHaveBeenCalledWith('/uploads/')
    expect(result).toBe(LISTING)
    const state = useSalesStore.getState()
    expect(state.savedUploads).toHaveLength(2)
    expect(state.storageUsage).toEqual(LISTING.usage)
    expect(state.cloudStorageEnabled).toBe(true)
    expect(state.savedUploadsLoading).toBe(false)
    expect(state.savedUploadsError).toBeNull()
  })

  it('reports a load failure without leaving the spinner running', async () => {
    api.get.mockRejectedValueOnce({
      response: {
        status: 502,
        data: { detail: 'Saved uploads are temporarily unavailable. Please try again.' },
      },
    })

    const result = await useSalesStore.getState().fetchSavedUploads()

    expect(result).toBeNull()
    const state = useSalesStore.getState()
    expect(state.savedUploads).toEqual([])
    expect(state.savedUploadsLoading).toBe(false)
    expect(state.savedUploadsError).toBe(
      'Saved uploads are temporarily unavailable. Please try again.',
    )
  })

  it('ignores a stale list response that resolves after a newer request', async () => {
    let resolveFirst
    const first = new Promise((resolve) => {
      resolveFirst = resolve
    })
    api.get
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({ data: { ...LISTING, uploads: [LISTING.uploads[1]] } })

    const firstCall = useSalesStore.getState().fetchSavedUploads()
    const secondCall = useSalesStore.getState().fetchSavedUploads()
    await secondCall
    resolveFirst({ data: LISTING })
    await firstCall

    const state = useSalesStore.getState()
    expect(state.savedUploads.map((u) => u.file_id)).toEqual([OTHER_ID])
  })

  it('deletes a saved upload and applies the returned usage', async () => {
    useSalesStore.setState({
      savedUploads: LISTING.uploads,
      storageUsage: LISTING.usage,
      cloudStorageEnabled: true,
      fileId: FILE_ID,
      data: { row_count: 42 },
      filename: 'shop-export.csv',
    })
    const afterDelete = { used_bytes: MiB, limit_bytes: LIMIT, file_count: 1 }
    api.delete.mockResolvedValueOnce({
      data: { message: 'Upload deleted.', file_id: FILE_ID, freed_bytes: 5 * MiB, usage: afterDelete },
    })

    const result = await useSalesStore.getState().deleteSavedUpload(FILE_ID)

    expect(api.delete).toHaveBeenCalledWith(`/uploads/${FILE_ID}`)
    expect(result.usage).toEqual(afterDelete)
    const state = useSalesStore.getState()
    expect(state.savedUploads.map((u) => u.file_id)).toEqual([OTHER_ID])
    expect(state.storageUsage).toEqual(afterDelete)
    // The deleted upload was the one loaded in the dashboard → that state is cleared.
    expect(state.fileId).toBeNull()
    expect(state.data).toBeNull()
  })

  it('keeps the currently loaded file when a different saved upload is deleted', async () => {
    useSalesStore.setState({
      savedUploads: LISTING.uploads,
      storageUsage: LISTING.usage,
      cloudStorageEnabled: true,
      fileId: FILE_ID,
      data: { row_count: 42 },
    })
    api.delete.mockResolvedValueOnce({
      data: {
        message: 'Upload deleted.',
        file_id: OTHER_ID,
        freed_bytes: MiB,
        usage: { used_bytes: 5 * MiB, limit_bytes: LIMIT, file_count: 1 },
      },
    })

    await useSalesStore.getState().deleteSavedUpload(OTHER_ID)

    const state = useSalesStore.getState()
    expect(state.fileId).toBe(FILE_ID)
    expect(state.data).toEqual({ row_count: 42 })
    expect(state.savedUploads.map((u) => u.file_id)).toEqual([FILE_ID])
  })

  it('surfaces a delete failure and keeps the row in place', async () => {
    useSalesStore.setState({
      savedUploads: LISTING.uploads,
      storageUsage: LISTING.usage,
      cloudStorageEnabled: true,
    })
    api.delete.mockRejectedValueOnce({
      response: {
        status: 502,
        data: { detail: 'Could not delete this upload. Please try again.' },
      },
    })

    await expect(useSalesStore.getState().deleteSavedUpload(FILE_ID)).rejects.toBeTruthy()

    const state = useSalesStore.getState()
    expect(state.savedUploads).toHaveLength(2)
    expect(state.savedUploadsError).toBe('Could not delete this upload. Please try again.')
  })

  it('shows the server quota sentence when an upload is rejected with structured 413 detail', async () => {
    const message =
      'Storage limit reached: this file needs 2 MB, but your account uses 24 MB of 25 MB. Delete a saved upload to free space, then try again.'
    api.post.mockRejectedValueOnce({
      response: {
        status: 413,
        data: { detail: { code: 'storage_quota_exceeded', message, used_bytes: 24 * MiB, limit_bytes: LIMIT, required_bytes: 2 * MiB } },
      },
    })
    api.get.mockResolvedValueOnce({ data: LISTING })

    await expect(
      useSalesStore.getState().uploadFile(new File(['shop'], 'shop-export.csv', { type: 'text/csv' })),
    ).rejects.toBeTruthy()

    expect(useSalesStore.getState().error).toBe(message)
    expect(useSalesStore.getState().error).not.toBe('[object Object]')
    // The 413 also refreshes the quota meter so the user sees current usage.
    expect(api.get).toHaveBeenCalledWith('/uploads/')
  })

  it('clears saved upload state and ignores list responses that started before sign-out', async () => {
    useSalesStore.setState({
      savedUploads: LISTING.uploads,
      storageUsage: LISTING.usage,
      cloudStorageEnabled: true,
      savedUploadsError: 'old error',
      fileId: FILE_ID,
      filename: 'shop-export.csv',
      data: { row_count: 42 },
      uploadErrors: [{ row: 1 }],
    })

    let resolveStale
    api.get.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStale = resolve
      }),
    )
    const staleCall = useSalesStore.getState().fetchSavedUploads()

    useSalesStore.getState().resetSession()

    let state = useSalesStore.getState()
    expect(state.savedUploads).toEqual([])
    expect(state.storageUsage).toBeNull()
    expect(state.cloudStorageEnabled).toBe(false)
    expect(state.savedUploadsError).toBeNull()
    expect(state.fileId).toBeNull()
    expect(state.data).toBeNull()
    expect(state.uploadErrors).toEqual([])

    resolveStale({ data: LISTING })
    await staleCall

    state = useSalesStore.getState()
    expect(state.savedUploads).toEqual([])
    expect(state.storageUsage).toBeNull()
    expect(state.cloudStorageEnabled).toBe(false)
    expect(state.savedUploadsLoading).toBe(false)
  })

  it('downloads an owned saved upload as a blob and clears stale listing errors', async () => {
    const blob = new Blob(['item,amount\nKurta,1200'], { type: 'text/csv' })
    api.get.mockResolvedValueOnce({ data: blob })
    useSalesStore.setState({ savedUploadsError: 'old error' })

    const result = await useSalesStore.getState().downloadSavedUpload(FILE_ID)

    expect(api.get).toHaveBeenCalledWith(`/uploads/${FILE_ID}/download`, { responseType: 'blob' })
    expect(result).toBe(blob)
    expect(useSalesStore.getState().savedUploadsError).toBeNull()
  })

  it('surfaces a helpful message when a saved upload can no longer be downloaded', async () => {
    api.get.mockRejectedValueOnce({ response: { status: 404 } })

    await expect(useSalesStore.getState().downloadSavedUpload(FILE_ID)).rejects.toBeTruthy()

    expect(useSalesStore.getState().savedUploadsError).toBe(
      'This file is no longer available. Upload it again to continue.',
    )
  })
})
