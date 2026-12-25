import Icon from '../common/Icon'
import { formatStorageBytes } from '../../utils/fileFormat'

/**
 * Per-account storage quota meter, shared by the Saved files page, the
 * compact recent-files card on Upload and the Profile summary.
 *
 * Renders nothing until the server has reported a real limit, so callers
 * never show a fabricated "0 of 0" bar while loading or when cloud storage
 * is disabled.
 */
export default function StorageMeter({ usage, className = '' }) {
  const usedBytes = Number(usage?.used_bytes) || 0
  const limitBytes = Number(usage?.limit_bytes) || 0
  if (!(limitBytes > 0)) return null

  const rawPercent = (usedBytes / limitBytes) * 100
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

  const fileCount = Number(usage?.file_count) || 0
  const fileLabel = `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`

  return (
    <div className={className}>
      <div className="flex items-center justify-between gap-2 text-[11.5px] mb-1">
        <span style={{ color: 'var(--text-secondary)' }}>
          Storage used
          <span style={{ color: 'var(--text-muted)' }}> · {fileLabel}</span>
        </span>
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
      <p className="text-[11px] mt-1.5 flex items-start gap-1.5" style={{ color: 'var(--text-muted)' }}>
        <Icon name="lock" className="w-3.5 h-3.5 shrink-0 mt-px" />
        <span>{quotaHint}</span>
      </p>
    </div>
  )
}
