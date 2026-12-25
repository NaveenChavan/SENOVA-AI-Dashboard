import { useId, useState } from 'react'
import { Link } from 'react-router-dom'

import Icon from '../common/Icon'
import StorageMeter from './StorageMeter'
import { fileTypeLabel, formatSavedDate, formatStorageBytes } from '../../utils/fileFormat'

// Re-exported for existing imports/tests while the helpers live in one place.
export { formatSavedDate, formatStorageBytes }

/** Trigger a browser download for a blob returned by the backend. */
function saveBlob(blob, filename) {
  if (typeof window === 'undefined' || !(blob instanceof Blob)) return
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename || 'upload'
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * Saved uploads + per-account storage quota.
 *
 * Files listed here live in Cloudflare R2/D1 behind the backend, so they can
 * be reopened or downloaded after a Render restart or from another device.
 * Nothing is ever auto-deleted: deleting a row here (with an inline
 * confirmation) or deleting the account are the only ways bytes are freed.
 *
 * Presentational on purpose — the Upload/Files pages wire store actions in so
 * this can be exercised against plain props in tests.
 */
export default function SavedUploadsPanel({
  uploads = [],
  usage = null,
  loading = false,
  error = null,
  cloudEnabled = false,
  title = 'Saved uploads',
  subtitle = 'Kept in Cloudflare storage — reopen them on any device.',
  limit = null,
  viewAllTo = null,
  emptyMessage = null,
  showStorage = true,
  className = '',
  onOpen,
  onDownload,
  onDelete,
  onRetry,
}) {
  const titleId = useId()
  const [confirmingId, setConfirmingId] = useState(null)
  const [deletingId, setDeletingId] = useState(null)
  const [downloadingId, setDownloadingId] = useState(null)

  // Local-only mode (Cloudflare not configured) has nothing durable to show.
  if (!cloudEnabled && !loading && !error) return null

  const displayed = limit && limit > 0 ? uploads.slice(0, limit) : uploads
  const hiddenCount = uploads.length - displayed.length

  const handleDelete = async (fileId) => {
    setDeletingId(fileId)
    try {
      await onDelete?.(fileId)
    } catch {
      // The store puts the server's explanation in `error`, shown below.
    } finally {
      setDeletingId(null)
      setConfirmingId(null)
    }
  }

  const handleDownload = async (upload) => {
    if (!onDownload) return
    setDownloadingId(upload.file_id)
    try {
      const blob = await onDownload(upload.file_id)
      saveBlob(blob, upload.filename)
    } catch {
      // The store puts the server's explanation in `error`, shown below.
    } finally {
      setDownloadingId(null)
    }
  }

  return (
    <section
      className={`card card-pad text-left ${className}`}
      aria-labelledby={titleId}
      data-testid="saved-uploads-panel"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={titleId} className="text-[13px] font-semibold">
            {title}
          </h2>
          <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
            {subtitle}
          </p>
        </div>
        <span
          className="shrink-0 w-8 h-8 rounded-lg flex items-center justify-center"
          style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
          aria-hidden="true"
        >
          <Icon name="box" className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
        </span>
      </div>

      {showStorage && <StorageMeter usage={usage} className="mt-3" />}

      {error && (
        <p role="alert" className="note mt-3" data-tone="danger">
          <Icon name="alert" className="w-4 h-4 shrink-0 mt-px" />
          <span>{error}</span>
          {onRetry && uploads.length === 0 && (
            <button
              type="button"
              onClick={onRetry}
              className="ml-auto shrink-0 underline text-[11.5px] font-medium"
              style={{ color: 'inherit', background: 'none', border: 'none', cursor: 'pointer' }}
            >
              Retry
            </button>
          )}
        </p>
      )}

      {loading && uploads.length === 0 ? (
        <p role="status" className="text-xs mt-3" style={{ color: 'var(--text-muted)' }}>
          Loading saved uploads…
        </p>
      ) : uploads.length === 0 ? (
        !error && (
          <p className="text-xs mt-3" style={{ color: 'var(--text-muted)' }}>
            {emptyMessage || 'No saved uploads yet. Confirm a column mapping and your file will be kept here.'}
          </p>
        )
      ) : (
        <ul className="mt-3 divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
          {displayed.map((upload) => {
            const confirming = confirmingId === upload.file_id
            const deleting = deletingId === upload.file_id
            const downloading = downloadingId === upload.file_id
            const busy = deleting || downloading
            const dateLabel = formatSavedDate(upload.uploaded_at)
            const meta = [
              fileTypeLabel(upload),
              formatStorageBytes(upload.size_bytes),
              dateLabel,
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <li
                key={upload.file_id}
                className="flex items-center gap-2.5 py-2.5"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <span
                  className="shrink-0 w-9 h-9 rounded-lg flex flex-col items-center justify-center"
                  style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
                  aria-hidden="true"
                >
                  <Icon name="document" className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
                  <span
                    className="font-mono mt-0.5 leading-none"
                    style={{ fontSize: 7.5, fontWeight: 700, color: 'var(--text-muted)' }}
                  >
                    {fileTypeLabel(upload)}
                  </span>
                </span>

                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium truncate" title={upload.filename}>
                    {upload.filename}
                  </p>
                  <p className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-muted)' }}>
                    {meta}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {confirming ? (
                    <>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 28, padding: '0 10px', fontSize: '0.72rem' }}
                        onClick={() => setConfirmingId(null)}
                        disabled={busy}
                      >
                        Keep
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{
                          height: 28,
                          padding: '0 10px',
                          fontSize: '0.72rem',
                          background: 'var(--accent-red)',
                          borderColor: 'transparent',
                          color: '#ffffff',
                        }}
                        onClick={() => handleDelete(upload.file_id)}
                        disabled={busy}
                        aria-label={`Permanently delete ${upload.filename}`}
                      >
                        {deleting ? 'Deleting…' : 'Delete'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn"
                        style={{
                          height: 28,
                          padding: '0 10px',
                          fontSize: '0.72rem',
                          color: 'var(--accent-blue)',
                        }}
                        onClick={() => onOpen?.(upload.file_id)}
                        disabled={busy}
                      >
                        Open
                      </button>
                      {onDownload && (
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 28, padding: '0 10px', fontSize: '0.72rem' }}
                          onClick={() => handleDownload(upload)}
                          disabled={busy}
                          aria-label={`Download ${upload.filename}`}
                          title="Download the original file"
                        >
                          <Icon name="download" className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">
                            {downloading ? 'Saving…' : 'Download'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        style={{
                          height: 28,
                          padding: '0 10px',
                          fontSize: '0.72rem',
                          color: 'var(--accent-red)',
                        }}
                        onClick={() => setConfirmingId(upload.file_id)}
                        disabled={busy}
                        aria-label={`Delete ${upload.filename}`}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {(hiddenCount > 0 || (viewAllTo && uploads.length > 0)) && (
        <div
          className="mt-3 pt-3 flex items-center justify-between gap-2 text-[11.5px]"
          style={{ borderTop: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <span>
            {hiddenCount > 0
              ? `Showing ${displayed.length} of ${uploads.length} files`
              : `${uploads.length} saved ${uploads.length === 1 ? 'file' : 'files'}`}
          </span>
          {viewAllTo && (
            <Link
              to={viewAllTo}
              className="font-semibold underline underline-offset-2 shrink-0"
              style={{ color: 'var(--accent-blue)' }}
            >
              {hiddenCount > 0 ? 'View all saved files' : 'Manage saved files'}
            </Link>
          )}
        </div>
      )}
    </section>
  )
}
