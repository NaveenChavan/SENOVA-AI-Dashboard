import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Helmet } from 'react-helmet-async'
import { motion } from 'motion/react'

import useSalesStore from '../store/useSalesStore'
import SavedUploadsPanel from '../components/upload/SavedUploadsPanel'
import Icon from '../components/common/Icon'
import { fileTypeLabel } from '../utils/fileFormat'

const EASE = [0.16, 1, 0.3, 1]

const SORT_OPTIONS = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name (A–Z)' },
  { value: 'size', label: 'Largest first' },
]

function sortUploads(uploads, sort) {
  const sorted = [...uploads]
  sorted.sort((a, b) => {
    if (sort === 'oldest') return (a.uploaded_at || 0) - (b.uploaded_at || 0)
    if (sort === 'name') {
      return (
        (a.filename || '').localeCompare(b.filename || '', undefined, { sensitivity: 'base' }) ||
        (b.uploaded_at || 0) - (a.uploaded_at || 0)
      )
    }
    if (sort === 'size') return (b.size_bytes || 0) - (a.size_bytes || 0)
    return (b.uploaded_at || 0) - (a.uploaded_at || 0)
  })
  return sorted
}

/**
 * Saved files — the single, discoverable home for every confirmed upload.
 *
 * Files live in Cloudflare R2/D1 behind the Render backend, so this page can
 * list, search, reopen, download and delete them from any device. The same
 * actions are reachable from the compact panel on Upload and the account
 * menu, but this page is where the complete list and storage quota live.
 */
export default function SavedFiles() {
  const navigate = useNavigate()
  const {
    savedUploads,
    storageUsage,
    savedUploadsLoading,
    savedUploadsError,
    cloudStorageEnabled,
    fetchSavedUploads,
    deleteSavedUpload,
    downloadSavedUpload,
  } = useSalesStore()
  const [checked, setChecked] = useState(false)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState('newest')

  useEffect(() => {
    let active = true
    Promise.resolve(fetchSavedUploads()).finally(() => {
      if (active) setChecked(true)
    })
    return () => {
      active = false
    }
  }, [fetchSavedUploads])

  // If the last file is deleted while a filter is typed, clearing the filter
  // keeps the toolbar state in step with the empty list.
  useEffect(() => {
    if (savedUploads.length === 0 && search) setSearch('')
  }, [savedUploads.length, search])

  const query = search.trim().toLowerCase()
  const visibleUploads = useMemo(() => {
    const matched = query
      ? savedUploads.filter((upload) =>
          `${upload.filename || ''} ${fileTypeLabel(upload)}`.toLowerCase().includes(query),
        )
      : savedUploads
    return sortUploads(matched, sort)
  }, [savedUploads, query, sort])

  const cloudUnavailable =
    checked && !savedUploadsLoading && !savedUploadsError && !cloudStorageEnabled
  const showToolbar = cloudStorageEnabled && savedUploads.length > 0
  const emptyMessage = query
    ? `No saved files match “${search.trim()}”. Try a different filename or type, or clear the search.`
    : null

  return (
    <section className="mx-auto w-full" style={{ maxWidth: 900 }}>
      <Helmet>
        <title>Saved Files — SENOVA Digital Lab</title>
        <meta
          name="description"
          content="Reopen, download or delete the sales files saved to your SENOVA account."
        />
      </Helmet>

      <motion.div
        className="flex flex-col sm:flex-row sm:items-end justify-between gap-3"
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: EASE }}
      >
        <div className="min-w-0">
          <h1 className="text-display text-xl">Saved files</h1>
          <p className="text-xs mt-1 max-w-xl" style={{ color: 'var(--text-secondary)' }}>
            Every confirmed scan is kept in your account. Open its dashboard, download the original
            file, or delete it to free space — nothing is removed automatically.
          </p>
        </div>
        <Link to="/upload" className="btn-primary shrink-0 self-start sm:self-auto">
          <Icon name="upload" className="w-3.5 h-3.5" />
          Upload a new file
        </Link>
      </motion.div>

      {cloudUnavailable ? (
        <div className="card card-pad mt-4">
          <div className="flex items-start gap-3">
            <span
              className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center"
              style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
              aria-hidden="true"
            >
              <Icon name="folder" className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
            </span>
            <div className="min-w-0">
              <h2 className="text-[13px] font-semibold">Cloud storage is not enabled</h2>
              <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
                Saved files are unavailable because the backend has no Cloudflare storage configured.
                You can still upload a file and use its dashboard for this session.
              </p>
              <Link
                to="/upload"
                className="inline-block text-xs font-semibold underline underline-offset-2 mt-2"
                style={{ color: 'var(--accent-blue)' }}
              >
                Go to Upload
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <>
          {showToolbar && (
            <motion.div
              className="card card-pad mt-4"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, delay: 0.05, ease: EASE }}
            >
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1 min-w-0">
                  <Icon
                    name="search"
                    className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    style={{ color: 'var(--text-muted)' }}
                  />
                  <input
                    type="search"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    aria-label="Search saved files"
                    placeholder="Search by filename or type…"
                    className="field-input w-full"
                    style={{ paddingLeft: 34 }}
                    autoComplete="off"
                  />
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <select
                    aria-label="Sort saved files"
                    className="filter-select flex-1 sm:flex-none"
                    value={sort}
                    onChange={(event) => setSort(event.target.value)}
                  >
                    {SORT_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  {query && (
                    <button type="button" className="btn shrink-0" onClick={() => setSearch('')}>
                      Clear
                    </button>
                  )}
                </div>
              </div>
              {query && (
                <p className="text-[11.5px] mt-2" style={{ color: 'var(--text-muted)' }}>
                  Showing {visibleUploads.length} of {savedUploads.length}{' '}
                  {savedUploads.length === 1 ? 'file' : 'files'} matching “{search.trim()}”.
                </p>
              )}
            </motion.div>
          )}

          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35, delay: 0.1, ease: EASE }}
          >
            <SavedUploadsPanel
              className={showToolbar ? 'mt-[var(--gap)]' : 'mt-4'}
              uploads={visibleUploads}
              usage={storageUsage}
              loading={savedUploadsLoading}
              error={savedUploadsError}
              cloudEnabled={cloudStorageEnabled}
              title="Files in your account"
              subtitle="Stored privately under your verified email — visible only to you."
              emptyMessage={emptyMessage}
              onOpen={(fileId) => navigate(`/dashboard?fileId=${encodeURIComponent(fileId)}`)}
              onDownload={downloadSavedUpload}
              onDelete={deleteSavedUpload}
              onRetry={fetchSavedUploads}
            />
          </motion.div>
        </>
      )}
    </section>
  )
}
