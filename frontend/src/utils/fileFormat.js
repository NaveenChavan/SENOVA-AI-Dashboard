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

/** Short uppercase type label for a saved upload (CSV, XLSX…). */
export function fileTypeLabel(upload) {
  const ext = String(upload?.ext || upload?.filename?.match(/\.[^.]+$/)?.[0] || '')
    .replace(/^\./, '')
    .toUpperCase()
  return ext || 'FILE'
}

/** Format a Firebase date string/Date and return an empty string if invalid. */
export function formatAccountDate(value) {
  if (!value) return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
}
