import { useEffect, useState, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Helmet } from 'react-helmet-async'
import { motion } from 'motion/react'

import useSalesStore from '../store/useSalesStore'
import FileDropzone from '../components/upload/FileDropzone'
import ColumnMappingScreen from '../components/upload/ColumnMappingScreen'
import AiConsentModal from '../components/upload/AiConsentModal'
import InvoiceTotalWarningModal from '../components/upload/InvoiceTotalWarningModal'
import AiNoticeBanner, { PipelineTimingNote } from '../components/upload/AiNoticeBanner'
import RowErrorsBanner from '../components/dashboard/RowErrorsBanner'
import Icon from '../components/common/Icon'
import { formatStorageBytes } from '../utils/fileFormat'

// Minimum visible duration for each step (ms)
const MIN_STEP_DURATION = 600
// Extra delay after step 4 becomes active before navigation (ms)
const STEP4_HOLD_DURATION = 700

/**
 * Upload page — two steps in one route.
 *
 * Step 1 is a compact hero plus the dropzone, sized to fit a phone screen
 * without scrolling. Step 2 replaces the whole page with the column-mapping
 * table, because confirming the mapping is the only task at that point.
 *
 * A pipeline stepper sits above both steps so the user always knows where
 * they are in Upload → Confirm columns → Validate rows → Build dashboard.
 * Its active step is derived from real store state (mappingPreview,
 * isLoading, uploadDone) — never a separate, fakeable progress value.
 */

const EASE = [0.16, 1, 0.3, 1]

const PIPELINE_STEPS = [
  { key: 'upload', label: 'Upload' },
  { key: 'confirm', label: 'Confirm columns' },
  { key: 'validate', label: 'Validate rows' },
  { key: 'build', label: 'Build dashboard' },
]

function PipelineStepper({ activeIndex }) {
  return (
    <nav aria-label="Upload progress" className="mb-6">
      <ol className="flex items-center justify-center gap-1.5 sm:gap-2">
        {PIPELINE_STEPS.map((step, i) => {
          const done = i < activeIndex
          const current = i === activeIndex
          return (
            <li key={step.key} className="flex items-center gap-1.5 sm:gap-2">
              <div className="flex items-center gap-1.5">
                <motion.span
                  className="flex items-center justify-center rounded-full text-[11px] font-bold shrink-0"
                  style={{
                    width: 22,
                    height: 22,
                    background: done || current ? 'var(--gradient-accent)' : 'var(--bg-input)',
                    color: done || current ? '#ffffff' : 'var(--text-muted)',
                    boxShadow: current ? 'var(--shadow-glow)' : 'none',
                  }}
                  animate={current ? { scale: [1, 1.08, 1] } : { scale: 1 }}
                  transition={current ? { duration: 1.6, repeat: Infinity, ease: 'easeInOut' } : { duration: 0.2 }}
                >
                  {done ? <Icon name="check" className="w-3 h-3" /> : i + 1}
                </motion.span>
                <span
                  className="text-[12px] font-medium hidden sm:inline"
                  style={{ color: current ? 'var(--text-primary)' : 'var(--text-muted)' }}
                >
                  {step.label}
                </span>
              </div>
              {i < PIPELINE_STEPS.length - 1 && (
                <span
                  aria-hidden="true"
                  className="w-4 sm:w-6 h-px shrink-0"
                  style={{ background: done ? 'var(--accent-blue)' : 'var(--border-subtle)' }}
                />
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

export default function Upload() {
  const navigate = useNavigate()
  const {
    uploadFile,
    confirmMapping,
    cancelMapping,
    mappingPreview,
    mappingWarnings,
    acknowledgeMappingWarnings,
    dismissMappingWarnings,
    isLoading,
    validationMessage,
    error,
    uploadErrors,
    aiConsent,
    aiConsentAnswer,
    aiAvailable,
    aiCapabilitiesLoading,
    aiNotice,
    pipelineTimings,
    persistConsent,
    fetchAiCapabilities,
    savedUploads,
    storageUsage,
    savedUploadsLoading,
    savedUploadsError,
    cloudStorageEnabled,
    fetchSavedUploads,
  } = useSalesStore()
  const [uploadDone, setUploadDone] = useState(false)
  const [reopeningConsent, setReopeningConsent] = useState(false)
  const validateStartRef = useRef(null)

  // Consent has to be settled *before* a file is sent, because it travels on
  // the upload request. So the page asks on mount whenever the server says AI
  // is available and the user has never answered. `reopeningConsent` is the
  // user asking again later — the answer is changed, never guessed at.
  useEffect(() => {
    fetchAiCapabilities()
  }, [fetchAiCapabilities])

  // Durable uploads live behind the backend; this page only needs the quota
  // summary to point at /files, so fetch the numbers without listing rows here.
  useEffect(() => {
    fetchSavedUploads()
  }, [fetchSavedUploads])

  const consentOpen = (aiAvailable && aiConsentAnswer === null) || reopeningConsent

  const answerConsent = (granted) => {
    persistConsent(granted)
    setReopeningConsent(false)
  }

  const handleFile = async (file) => {
    setUploadDone(false)
    validateStartRef.current = null
    try {
      // Step 1 only returns a column-mapping preview; whether the data is
      // usable is decided after the user confirms the mapping.
      await uploadFile(file)
    } catch {
      // Error already stored in the store.
    }
  }

  const handleConfirmMapping = async (mapping, userSelectedColumns = [], rememberMapping = false) => {
    const fileId = useSalesStore.getState().fileId
    validateStartRef.current = Date.now()
    try {
      const response = await confirmMapping(fileId, mapping, userSelectedColumns, rememberMapping)
      // A null response means either a stored error or a non-blocking 409
      // advisory (warning dialog now open) — in both cases, do not navigate.
      await finishAndNavigate(response, fileId)
    } catch {
      // Error already stored; stay on this page to show it.
    }
  }

  // Module 2.4: user acknowledged the invoice-total advisory → retry with
  // acknowledge_warnings=true using the preserved mapping, then navigate.
  const handleAcknowledgeWarning = async () => {
    const fileId = useSalesStore.getState().fileId
    validateStartRef.current = Date.now()
    try {
      const response = await acknowledgeMappingWarnings()
      await finishAndNavigate(response, fileId)
    } catch {
      // Error already stored; stay on this page to show it.
    }
  }

  // Shared success path: hold the final pipeline steps visibly, then navigate.
  const finishAndNavigate = async (response, fileId) => {
    if (!response || !(response.valid_count > 0)) return
    const elapsed = Date.now() - validateStartRef.current
    if (elapsed < MIN_STEP_DURATION) {
      await new Promise(resolve => setTimeout(resolve, MIN_STEP_DURATION - elapsed))
    }
    setUploadDone(true)
    await new Promise(resolve => setTimeout(resolve, STEP4_HOLD_DURATION))
    navigate(`/dashboard?fileId=${fileId}`)
  }

  // Real pipeline position: 0 while choosing a file, 1 once mapping is shown,
  // 2 while confirm-mapping is in flight (validating rows), 3 once done and
  // about to navigate into the built dashboard.
  const activeIndex = uploadDone ? 3 : mappingPreview ? (isLoading ? 2 : 1) : 0

  // ── Step 2: mapping confirmation ─────────────────────────────────────
  if (mappingPreview) {
    return (
      <section className="mx-auto w-full" style={{ maxWidth: 900 }}>
        <Helmet>
          <title>Confirm Columns — SENOVA AI Dashboard</title>
        </Helmet>

        <PipelineStepper activeIndex={activeIndex} />

        {/* Only says something when the AI tier actually limited something, so
            a clean run shows no banner at all rather than a reassuring one. */}
        <div className="space-y-2 mb-3">
          <AiNoticeBanner notice={aiNotice} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <PipelineTimingNote timings={pipelineTimings} aiEnabled={mappingPreview.ai_enabled ?? aiAvailable} preview={mappingPreview} />
            {mappingPreview.ai_enabled && (
              <button
                type="button"
                className="text-[11.5px] underline"
                style={{ color: 'var(--text-muted)' }}
                onClick={() => setReopeningConsent(true)}
              >
                {aiConsent ? 'AI is on — change this' : 'AI is off — what would it send?'}
              </button>
            )}
          </div>
        </div>

        <ColumnMappingScreen
          preview={mappingPreview}
          onConfirm={handleConfirmMapping}
          onCancel={cancelMapping}
          submitting={isLoading}
          initialOpenClarification={Boolean(
            mappingPreview?.detected_columns?.some(
              (c) => !c.recognised_unused && ((c.evidence_candidates && c.evidence_candidates.length > 0) || Boolean(c.needs_review))
            )
          )}
        />

        {error && (
          <p className="note mt-3" data-tone="danger" role="alert">
            <Icon name="alert" className="w-4 h-4 shrink-0 mt-px" />
            <span>{error}</span>
          </p>
        )}

        <AiConsentModal
          open={reopeningConsent}
          onAccept={() => answerConsent(true)}
          onDecline={() => answerConsent(false)}
          onClose={() => setReopeningConsent(false)}
        />

        <InvoiceTotalWarningModal
          open={mappingWarnings.length > 0}
          warnings={mappingWarnings}
          submitting={isLoading}
          onGoBack={dismissMappingWarnings}
          onAcknowledge={handleAcknowledgeWarning}
        />
      </section>
    )
  }

  // ── Step 1: choose a file ────────────────────────────────────────────

  // Single-row pointer to the one page that lists files. No file rows here —
  // the uploader stays focused on the next upload.
  const savedFileCount = storageUsage?.file_count ?? savedUploads.length
  const savedUsed = storageUsage ? formatStorageBytes(storageUsage.used_bytes) : null
  const savedLimit = storageUsage ? formatStorageBytes(storageUsage.limit_bytes) : null
  const savedPercent =
    storageUsage?.limit_bytes > 0 ? (storageUsage.used_bytes / storageUsage.limit_bytes) * 100 : 0
  const showSavedFilesLink =
    cloudStorageEnabled || savedUploadsLoading || Boolean(savedUploadsError)

  return (
    <section className="mx-auto w-full" style={{ maxWidth: 560 }}>
      <Helmet>
        <title>Upload Data — SENOVA AI Dashboard | Retail &amp; MSME Analytics</title>
        <meta
          name="description"
          content="Upload your CSV or Excel sales data to generate AI-powered retail analytics, forecasts, reorder priorities and a CA-style financial report."
        />
      </Helmet>

      <PipelineStepper activeIndex={activeIndex} />

      {/* The consent question comes before the dropzone, and the dropzone waits
          for it. Sending the file first and asking afterwards would be asking
          for permission retroactively — and with it, an upload that already
          went out with no answer recorded. */}
      <AiConsentModal
        open={consentOpen}
        onAccept={() => answerConsent(true)}
        onDecline={() => answerConsent(false)}
        onClose={() => answerConsent(false)}
      />

      <motion.div
        className="text-center mb-4"
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: EASE }}
      >
        <span className="badge-glow mb-3 px-3" style={{ height: 26 }}>
          <Icon name="spark" className="w-3 h-3" />
          Computed analytics engine
        </span>

        <h1 className="text-display text-xl mb-1.5">Upload your sales data</h1>
        <p className="text-xs mx-auto" style={{ color: 'var(--text-secondary)', maxWidth: 420 }}>
          Drop your daily sales CSV or Excel file — any column layout works. You'll confirm your columns next, then
          SENOVA validates every row and builds the dashboard.
        </p>
      </motion.div>

      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.45, delay: 0.1, ease: EASE }}
      >
        <FileDropzone
          onFileSelected={handleFile}
          disabled={isLoading || consentOpen || aiCapabilitiesLoading}
          progressMessage={validationMessage}
        />
      </motion.div>

      <div className="mt-3 space-y-2">
        {/* Reopening the modal must not read as an error, so this sits above
            the message list and says plainly that nothing was sent. */}
        {reopeningConsent && (
          <p className="note" data-tone="info" role="status">
            <Icon name="lock" className="w-4 h-4 shrink-0 mt-px" />
            <span>Nothing has been sent. Your answer applies to the next upload.</span>
          </p>
        )}

        {error && (
          <p className="note" data-tone="danger" role="alert">
            <Icon name="alert" className="w-4 h-4 shrink-0 mt-px" />
            <span>{error}</span>
          </p>
        )}

        {uploadDone && !isLoading && uploadErrors.length > 0 && <RowErrorsBanner errors={uploadErrors} />}

        {uploadDone && !isLoading && uploadErrors.length === 0 && !error && (
          <p className="note" data-tone="success">
            <Icon name="check" className="w-4 h-4 shrink-0 mt-px" />
            <span>All rows validated. Opening your dashboard…</span>
          </p>
        )}
      </div>

      {showSavedFilesLink && (
        <Link
          to="/files"
          className="card mt-4 flex items-center gap-3 px-4 py-3 no-underline"
          aria-label="View saved files and storage usage"
        >
          <span
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center"
            style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
            aria-hidden="true"
          >
            <Icon name="folder" className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
          </span>
          <span className="min-w-0 flex-1">
            <span
              className="block text-[13px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              Saved files
            </span>
            <span
              className="flex flex-wrap items-center gap-x-1 text-[11.5px] leading-snug"
              style={{ color: 'var(--text-muted)' }}
            >
              {savedUploadsError ? (
                <span>Could not load saved files — open to retry</span>
              ) : storageUsage ? (
                <>
                  <span>
                    {savedFileCount} {savedFileCount === 1 ? 'file' : 'files'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {savedUsed} of {savedLimit}
                  </span>
                  {savedPercent >= 80 && (
                    <span
                      className="inline-flex items-center gap-1"
                      style={{
                        color: savedPercent >= 100 ? 'var(--accent-red)' : 'var(--accent-amber)',
                        fontWeight: 600,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="inline-block rounded-full shrink-0"
                        style={{
                          width: 5,
                          height: 5,
                          background: 'currentColor',
                        }}
                      />
                      {savedPercent >= 100 ? 'Storage full' : 'Almost full'}
                    </span>
                  )}
                </>
              ) : (
                <span>Checking saved files…</span>
              )}
            </span>
          </span>
          <span
            className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold"
            style={{ color: 'var(--accent-blue)' }}
          >
            View
            <Icon name="chevronRight" className="w-3.5 h-3.5" />
          </span>
        </Link>
      )}
    </section>
  )
}
