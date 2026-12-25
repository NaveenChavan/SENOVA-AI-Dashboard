import { useState } from 'react'

import Icon from '../common/Icon'

/** Human-readable byte label (25 MiB renders as “25 MB”). */
export function formatStorageBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  const kb = value / 1024
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, '')} KB`
  const mb = kb / 1024
  return `${mb.toFixed(1).replace(/\.0$/, '')} MB`
}

/** Saved timestamp (seconds since epoch) as a short local date. */
export function formatSavedDate(seconds) {
  const date = new Date((Number(seconds) || 0) * 1000)
  if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return ''
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * Saved uploads + per-account storage quota.
 *
 * Files listed here live in Cloudflare R2/D1 behind the backend, so they can
 * be reopened after a Render restart or from another device. Nothing is ever
 * auto-deleted: deleting a row here (with an inline confirmation) or deleting
 * the account are the only ways bytes are freed.
 *
 * Presentational on purpose — the Upload page wires store actions in so this
 * can be exercised against plain props in tests.
 */
export default function SavedUploadsPanel({
  uploads = [],
  usage = null,
  loading = false,
  error = null,
  cloudEnabled = false,
  onOpen,
  onDelete,
  onRetry,
}) {
  const [confirmingId, setConfirmingId] = useState(null)
  const [deletingId, setDeletingId] = useState(null)

  // Local-only mode (Cloudflare not configured) has nothing durable to show.
  if (!cloudEnabled && !loading && !error) return null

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

  const usedBytes = Number(usage?.used_bytes) || 0
  const limitBytes = Number(usage?.limit_bytes) || 0
  const hasUsage = limitBytes > 0
  const rawPercent = hasUsage ? (usedBytes / limitBytes) * 100 : 0
  const percent = Math.min(100, Math.round(rawPercent))
  const usedLabel = formatStorageBytes(usedBytes)
  const limitLabel = formatStorageBytes(limitBytes)
  const barColor =
    rawPercent >= 100
      ? 'var(--accent-red)'
      : rawPercent >= 80
        ? 'var(--accent-amber)'
        : 'var(--accent-blue)'

  let quotaHint = 'Files stay until you delete them — nothing is removed automatically.'
  if (rawPercent >= 100) {
    quotaHint = 'Storage is full. Delete a saved upload to free space before adding another.'
  } else if (rawPercent >= 80) {
    quotaHint = 'Almost full. Delete a saved upload you no longer need to free space.'
  }

  return (
    <section
      className="card p-4 mt-4 text-left"
      aria-labelledby="saved-uploads-title"
      data-testid="saved-uploads-panel"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="saved-uploads-title" className="text-[13px] font-semibold">
            Saved uploads
          </h2>
          <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
            Kept in Cloudflare storage — reopen them on any device.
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

      {hasUsage && (
        <div className="mt-3">
          <div className="flex items-center justify-between gap-2 text-[11.5px] mb-1">
            <span style={{ color: 'var(--text-secondary)' }}>Storage used</span>
            <span className="font-mono" data-testid="storage-usage-label">
              {usedLabel} of {limitLabel}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Storage used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${usedLabel} of ${limitLabel} used`}
            className="h-1.5 w-full rounded-full overflow-hidden"
            style={{ background: 'var(--bg-input)' }}
          >
            <div
              className="h-full rounded-full"
              style={{
                width: `${rawPercent > 0 ? Math.max(percent, 2) : 0}%`,
                background: barColor,
                transition: 'width 200ms ease',
              }}
            />
          </div>
          <p className="text-[11px] mt-1.5" style={{ color: 'var(--text-muted)' }}>
            {quotaHint}
          </p>
        </div>
      )}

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
            No saved uploads yet. Confirm a column mapping and your file will be kept here.
          </p>
        )
      ) : (
        <ul className="mt-3 divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
          {uploads.map((upload) => {
            const confirming = confirmingId === upload.file_id
            const deleting = deletingId === upload.file_id
            const dateLabel = formatSavedDate(upload.uploaded_at)
            const meta = [formatStorageBytes(upload.size_bytes), dateLabel].filter(Boolean).join(' · ')
            return (
              <li
                key={upload.file_id}
                className="flex items-center gap-2.5 py-2"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <span
                  className="shrink-0 w-8 h-8 rounded-lg flex items-center justify-center"
                  style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
                  aria-hidden="true"
                >
                  <Icon name="document" className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
                </span>

                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium truncate" title={upload.filename}>
                    {upload.filename}
                  </p>
                  <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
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
                        disabled={deleting}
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
                        disabled={deleting}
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
                      >
                        Open
                      </button>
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
    </section>
  )
}
