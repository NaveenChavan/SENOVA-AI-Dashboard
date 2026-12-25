import { create } from 'zustand'
import axios from 'axios'
import api from '../services/api'

/**
 * Single source of truth for upload + analytics state.
 *
 * Structure
 * ---------
 * 1. **Upload flow** — file → column-mapping preview → confirmed mapping.
 * 2. **Query state** — the date window and dimension filters that every Pro
 *    request carries, so the KPI cards, charts, insights, inventory, P&L and PDF
 *    always describe the same slice of data.
 * 3. **Fetchers** — one per endpoint. Each is cancellable: switching filter
 *    quickly must not let a slow earlier response overwrite a newer one.
 */

/** In-flight requests, keyed by purpose, so a newer call aborts the older one. */
const controllers = new Map()

function freshSignal(key) {
  controllers.get(key)?.abort()
  const controller = new AbortController()
  const signal = controller.signal
  // AbortController cancellation is necessary but not sufficient: a response
  // can still win the race if it resolves after abort. Tag the signal so every
  // fetcher can ignore any response that is no longer the newest request.
  signal.__senovaController = controller
  controllers.set(key, controller)
  return signal
}

function isLatestSignal(key, signal) {
  return Boolean(signal && controllers.get(key) === signal.__senovaController)
}

/** True for the "request superseded / component unmounted" cases we ignore. */
function isCancelled(error) {
  return axios.isCancel(error) || error?.code === 'ERR_CANCELED'
}

/** Human-readable error text, preferring the server's own explanation. */
function messageFrom(error, fallback) {
  const status = error?.response?.status
  const detail = error?.response?.data?.detail
  // Storage quota (413) sends a structured detail so the UI can say exactly
  // how much space is used and what to do next. Handle it before the generic
  // status checks so the concrete quota sentence wins.
  if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
    if (detail.code === 'storage_quota_exceeded' || status === 413) return detail.message
  }
  if (status === 409) {
    return 'Please re-upload this file and confirm your column mapping.'
  }
  if (status === 404) {
    return 'This file is no longer available. Upload it again to continue.'
  }
  if (status === 413) {
    return 'This file is too large for the storage limit. Delete a saved upload to free space, then try again.'
  }
  if (typeof detail === 'string' && detail.trim()) return detail
  return error?.message || fallback
}

/** Incremented per saved-uploads request (and on sign-out) to drop stale responses. */
let savedUploadsSeq = 0

/**
 * Translate the UI's query state into the ``AnalysisQuery`` body the Pro
 * endpoints expect. Kept in one place so no caller can send a subtly different
 * shape (and get subtly different numbers).
 */
export function buildQueryBody(query) {
  const body = {
    time_filter: query.timeFilter ?? 'all',
    filters: query.filters ?? {},
  }
  if (query.timeFilter === 'custom') {
    body.start_date = query.startDate
    body.end_date = query.endDate
  }
  return body
}

const INITIAL_QUERY = {
  timeFilter: '30days',
  startDate: null,
  endDate: null,
  filters: {},
}

/**
 * Opt-in AI consent, in localStorage.
 *
 * UX only — the real guarantee is server-side. Both Gemini-calling endpoints
 * require `ai_consent` explicitly, so this value can only ever *withhold* a
 * request, never widen one. Kept under a versioned key so a future consent
 * that covers more than this does not silently inherit an older answer.
 */
const CONSENT_KEY = 'senova.aiConsent.v1'

/** 'granted' | 'declined', or null when the user has never been asked. */
export function readStoredConsent() {
  try {
    const raw = window.localStorage.getItem(CONSENT_KEY)
    return raw === 'granted' || raw === 'declined' ? raw : null
  } catch {
    // Private browsing or storage disabled. "Not answered" is the safe reading:
    // the server then sends nothing, and we ask again next time.
    return null
  }
}

export function writeStoredConsent(answer) {
  try {
    if (answer) window.localStorage.setItem(CONSENT_KEY, answer)
    else window.localStorage.removeItem(CONSENT_KEY)
  } catch {
    // Consent still applies for this session in memory; only the memory of it
    // is lost, which costs one extra prompt.
  }
}

/**
 * Index the AI rewrites by insight id, keeping only the verified ones.
 *
 * Done here rather than in the component so an unverified rewrite has no path
 * to the screen at all: the guarantee is "the UI cannot render it", not "the UI
 * is careful not to render it". The backend already decided this, so this is a
 * filter, not a second opinion — but the render is the thing worth making
 * unforgeable, because a bug there would put an invented number on a card.
 */
export function verifiedNarratives(aiText) {
  const map = {}
  for (const entry of aiText ?? []) {
    if (entry?.verified && entry?.text) map[entry.id] = entry.text
  }
  return map
}

const useSalesStore = create((set, get) => ({
  // ── Upload state ───────────────────────────────────────────────────────
  data: null,
  isLoading: false,
  error: null,
  fileId: null,
  filename: '',
  validationMessage: '',
  uploadErrors: [],
  refreshKey: 0,

  // ── Saved uploads (Cloudflare R2 + D1, per-email quota) ────────────────
  //
  // These survive Render restarts and device changes. The browser never
  // talks to Cloudflare directly — the backend mediates every call under the
  // signed-in user's Firebase identity.
  savedUploads: [],
  storageUsage: null,
  savedUploadsLoading: false,
  savedUploadsError: null,
  cloudStorageEnabled: false,

  /**
   * Column-mapping confirmation state — populated right after upload, cleared
   * once the user confirms. Every shop's export format is different, so this
   * screen always comes before analysis.
   */
  mappingPreview: null,

  /**
   * Module 2.4 — non-blocking invoice-total warning state. When confirm-mapping
   * returns HTTP 409 (requires_acknowledgement), the mapping screen stays
   * mounted and these hold the advisory plus the exact payload to retry with
   * ``acknowledge_warnings: true`` once the user intentionally proceeds.
   */
  mappingWarnings: [],
  pendingMapping: null,

  /** Actual date span of the uploaded data (set once mapping is confirmed). */
  dateRange: null,

/** Optional canonical fields this file provided (Branch, Discount, Stock…). */
  optionalFields: [],

  // ── Opt-in AI (2-tier column understanding) ───────────────────────────
  //
  // 'granted' | 'declined' | null. Null is the common first-run state and means
  // the upload page still owes the user a decision — not that consent is
  // assumed either way.
  aiConsentAnswer: readStoredConsent(),
  aiConsent: readStoredConsent() === 'granted',

  /** Whether the server says the AI tier could run at all (from GET /health). */
  aiAvailable: false,
  aiCapabilitiesLoading: false,

  /** Server explanation when the AI tier was unavailable or failed. */
  aiNotice: null,

  /** Real per-stage milliseconds from the last upload — measured, not invented. */
  pipelineTimings: null,

  /** Record the answer and remember it. Called by the consent modal. */
  persistConsent: (granted) => {
    const answer = granted ? 'granted' : 'declined'
    writeStoredConsent(answer)
    set({ aiConsent: granted, aiConsentAnswer: answer })
  },

  /**
   * Ask the server whether AI disambiguation is even available.
   *
   * Needed before uploading, because consent travels on the upload request
   * itself: a page that only learned the answer afterwards could never grant it
   * on the first upload. A failed probe reports "not available" on purpose —
   * with consent unset the server sends nothing either way, so a wrong "no" is
   * merely a missing prompt, while a wrong "yes" would be a consent the user
   * never gave.
   */
  fetchAiCapabilities: async () => {
    set({ aiCapabilitiesLoading: true })
    try {
      const { data } = await api.get('/health')
      const available = Boolean(data?.ai_enabled)
      set({ aiAvailable: available, aiCapabilitiesLoading: false })
      return available
    } catch {
      set({ aiAvailable: false, aiCapabilitiesLoading: false })
      return false
    }
  },

  /**
   * Step 1: store the file server-side and get back our best guess at
   * the column mapping. No analysis runs yet.
   */
  uploadFile: async (file) => {
    set({
      isLoading: true,
      error: null,
      data: null,
      uploadErrors: [],
      mappingPreview: null,
      aiNotice: null,
      pipelineTimings: null,
      validationMessage: 'Uploading to server...',
    })

    try {
      const form = new FormData()
      form.append('file', file)
      // Always sent, and false unless the user actively granted consent. The
      // server defaults an omitted field to false too, so this is belt and
      // braces — the point is that forgetting to send it can never widen
      // consent, only withhold it.
      form.append('ai_consent', get().aiConsent ? 'true' : 'false')

      const { data: preview } = await api.post('/upload/', form)

      set({
        fileId: preview.file_id,
        filename: preview.filename,
        mappingPreview: preview,
        // The server's own account of what it could and could not do, plus the
        // measured stage timings. Both are absent on an older backend.
        aiNotice: preview.ai_notice ?? null,
        pipelineTimings: preview.pipeline_timings ?? null,
        aiAvailable: preview.ai_enabled ?? get().aiAvailable,
        validationMessage: '',
      })

      return preview
    } catch (err) {
      set({ error: messageFrom(err, 'Upload failed. Please try again.'), validationMessage: '' })
      // Quota may have changed on another device/tab; refresh the meter.
      if (err?.response?.status === 413) get().fetchSavedUploads()
      throw err
    } finally {
      set({ isLoading: false })
    }
  },

  /**
   * Step 1.5: Run Tier 2 asynchronously if needed
   */
  runTier2Async: async (fileId) => {
    try {
      const currentConsent = useSalesStore.getState().aiConsent
      const { data: updatedPreview } = await api.post(`/upload/${fileId}/tier2`, {
        ai_consent: currentConsent
      })
      set((state) => {
        if (!state.mappingPreview || state.fileId !== fileId) return state
        // Keep the original preview but update the columns and timings
        return {
          mappingPreview: {
            ...state.mappingPreview,
            detected_columns: updatedPreview.detected_columns,
            ai_notice: updatedPreview.ai_notice ?? state.mappingPreview.ai_notice,
            pipeline_timings: updatedPreview.pipeline_timings ?? state.mappingPreview.pipeline_timings
          },
          aiNotice: updatedPreview.ai_notice ?? state.aiNotice,
          pipelineTimings: updatedPreview.pipeline_timings ?? state.pipelineTimings
        }
      })
      return updatedPreview
    } catch (err) {
      // Background AI failures shouldn't block the UI, just leave it as manual mapping
      // but WE MUST show the reason code so it doesn't fail silently.
      console.warn('Background AI tier failed:', err)
      
      const fallbackNotice = {
        reason_code: err.response?.data?.detail?.reason_code || err.response?.data?.reason_code || 'server_error',
        message: err.response?.data?.detail?.message || err.response?.data?.message || 'Background AI failed.'
      }
      
      set((state) => {
        if (!state.mappingPreview || state.fileId !== fileId) return state
        
        // Count how many are still pending (which will now fall back to manual mapping)
        const affected = state.mappingPreview.detected_columns.filter(c => c.source === 'pending').length
        const notice = { ...fallbackNotice, affected_columns: affected }
        
        const fallbackColumns = state.mappingPreview.detected_columns.map(c => 
          c.source === 'pending' ? { ...c, source: 'fallback' } : c
        )
        
        return {
          mappingPreview: {
            ...state.mappingPreview,
            detected_columns: fallbackColumns,
            ai_notice: notice
          },
          aiNotice: notice
        }
      })
      return null
    }
  },

  /**
   * Phase 4.1 — "Check again with AI". Explicit, user-initiated retry for
   * columns still unresolved after the automatic pass. Bypasses the server's
   * verdict cache (so this is a genuinely fresh opinion, not a replay) and is
   * subject to a 10-second server-side cooldown per file. The caller is
   * responsible for disabling the button while ``aiRecheckInFlight`` is true
   * and for surfacing ``retry_after_seconds`` from a 429 if it fires.
   */
  aiRecheckInFlight: false,
  forceRecheckTier2Async: async (fileId, targetColumns) => {
    const currentConsent = useSalesStore.getState().aiConsent
    set({ aiRecheckInFlight: true })
    try {
      const { data: updatedPreview } = await api.post(`/upload/${fileId}/tier2`, {
        ai_consent: currentConsent,
        force_recheck: true,
        target_columns: targetColumns && targetColumns.length ? targetColumns : null,
      })
      set((state) => {
        if (!state.mappingPreview || state.fileId !== fileId) return state
        return {
          mappingPreview: {
            ...state.mappingPreview,
            detected_columns: updatedPreview.detected_columns,
            ai_notice: updatedPreview.ai_notice ?? state.mappingPreview.ai_notice,
            pipeline_timings: updatedPreview.pipeline_timings ?? state.mappingPreview.pipeline_timings,
          },
          aiNotice: updatedPreview.ai_notice ?? state.aiNotice,
          pipelineTimings: updatedPreview.pipeline_timings ?? state.pipelineTimings,
        }
      })
      // Measured counts only — never fabricated when the server reports 0.
      return {
        columnsEvaluated: updatedPreview.columns_evaluated ?? 0,
        columnsResolved: updatedPreview.columns_resolved ?? 0,
      }
    } catch (err) {
      if (err?.response?.status === 429) {
        const detail = err.response.data?.detail || {}
        return {
          cooldown: true,
          retryAfterSeconds: detail.retry_after_seconds ?? 10,
          message: detail.message || 'Please wait before checking again.',
        }
      }
      console.warn('Forced AI recheck failed:', err)
      return {
        columnsEvaluated: 0,
        columnsResolved: 0,
        error: err.response?.data?.detail?.message || err.response?.data?.message || 'AI recheck failed.',
      }
    } finally {
      set({ aiRecheckInFlight: false })
    }
  },

  /**
   * Phase 4.2 — ask AI about up to 20 user-written column notes in one
   * request. Returns proposed roles only; nothing here changes ``mapping``
   * itself. The caller must collect explicit confirmation (and, for a
   * money-sensitive role, an extra confirmation) before folding a suggestion
   * into the mapping and calling ``confirmMapping``.
   */
  submitColumnNotes: async (fileId, notes) => {
    const currentConsent = useSalesStore.getState().aiConsent
    try {
      const { data } = await api.post(`/upload/${fileId}/column-notes`, {
        ai_consent: currentConsent,
        notes,
      })
      return data
    } catch (err) {
      console.warn('Column notes request failed:', err)
      return {
        suggestions: [],
        notes_echo: {},
        ai_notice: {
          message: err.response?.data?.detail?.message || 'Could not reach AI for notes.',
          reason_code: err.response?.data?.detail?.reason_code || 'server_error',
        },
      }
    }
  },

  /**
   * Step 2: send the confirmed mapping. Runs row-level validation server-side
   * and persists the mapping so every later request reuses it.
   */
  confirmMapping: async (fileId, mapping, userSelectedColumns = [], rememberMapping = false, acknowledgeWarnings = false) => {
    // Guard against duplicate submissions: ignore a new confirm while one is
    // already in flight (the UI also disables the buttons, this is defence).
    if (get().isLoading) return null
    set({ isLoading: true, error: null, validationMessage: 'Validating your data...' })

    try {
      const { data: uploadRes } = await api.post(`/upload/${fileId}/confirm-mapping`, {
        mapping,
        user_selected_columns: userSelectedColumns,
        remember_mapping: rememberMapping,
        acknowledge_warnings: acknowledgeWarnings,
      })

      if (uploadRes.valid_count === 0) {
        const msg = 'No valid rows found after mapping. Check your column choices and try again.'
        set({
          error: msg,
          uploadErrors: uploadRes.errors || [],
          validationMessage: '',
          mappingPreview: null,
        })
        throw new Error(msg)
      }

      set({
        uploadErrors: uploadRes.errors || [],
        validationMessage: '',
        mappingPreview: null,
        mappingWarnings: [],
        pendingMapping: null,
        dateRange: uploadRes.date_range || null,
        optionalFields: uploadRes.optional_fields || [],
      })

      return uploadRes
    } catch (err) {
      // Module 2.4: a 409 with requires_acknowledgement is a non-blocking
      // advisory, NOT a hard error. Keep the mapping screen mounted (so the
      // user's selections are preserved), stash the exact payload to retry, and
      // surface the warning. A 400 strong-evidence rejection is a real blocking
      // error and falls through to the error branch below.
      const detail = err?.response?.data?.detail
      if (
        err?.response?.status === 409 &&
        detail &&
        typeof detail === 'object' &&
        detail.requires_acknowledgement
      ) {
        set({
          mappingWarnings: Array.isArray(detail.warnings) ? detail.warnings : [],
          pendingMapping: { mapping, userSelectedColumns, rememberMapping },
          validationMessage: '',
          error: null,
        })
        // Signal the caller not to navigate, without raising a visible error.
        return null
      }

      set({ error: messageFrom(err, 'Could not validate your data. Please try again.'), validationMessage: '' })
      if (err?.response?.status === 413) get().fetchSavedUploads()
      throw err
    } finally {
      set({ isLoading: false })
    }
  },

  /**
   * Module 2.4 — retry the pending confirmation with acknowledge_warnings=true
   * after the user has intentionally confirmed a single-invoice advisory.
   * Preserves the uploaded file and the exact mapping that triggered the warning.
   */
  acknowledgeMappingWarnings: async () => {
    const { pendingMapping, fileId } = get()
    if (!pendingMapping || !fileId) return null
    const { mapping, userSelectedColumns, rememberMapping } = pendingMapping
    return get().confirmMapping(fileId, mapping, userSelectedColumns, rememberMapping, true)
  },

  /** Module 2.4 — dismiss the advisory and return to the mapping screen. */
  dismissMappingWarnings: () => set({ mappingWarnings: [], pendingMapping: null }),

  cancelMapping: () => set({ mappingPreview: null, fileId: null, filename: '', mappingWarnings: [], pendingMapping: null }),

  clearUploadErrors: () => set({ uploadErrors: [] }),

  /**
   * Load the caller's durable uploads + quota usage from the backend.
   *
   * The list is cleared at the start of every request so switching accounts in
   * the same tab can never flash the previous account's filenames while the
   * new request is in flight. A late response from an older request (or from
   * before sign-out) is ignored via ``savedUploadsSeq``.
   */
  fetchSavedUploads: async () => {
    const seq = ++savedUploadsSeq
    set({
      savedUploadsLoading: true,
      savedUploadsError: null,
      savedUploads: [],
    })
    try {
      const { data } = await api.get('/uploads/')
      if (seq !== savedUploadsSeq) return null
      set({
        savedUploads: Array.isArray(data?.uploads) ? data.uploads : [],
        storageUsage: data?.usage ?? null,
        cloudStorageEnabled: Boolean(data?.cloud_enabled),
        savedUploadsLoading: false,
      })
      return data
    } catch (err) {
      if (seq !== savedUploadsSeq) return null
      set({
        savedUploads: [],
        savedUploadsLoading: false,
        savedUploadsError: messageFrom(err, 'Could not load saved uploads. Please try again.'),
      })
      return null
    }
  },

  /**
   * Permanently delete one saved upload (R2 bytes + D1 metadata) and free its
   * quota. If it was the upload currently loaded, clear the dashboard state so
   * no figures from a deleted file stay on screen.
   */
  deleteSavedUpload: async (fileId) => {
    try {
      const { data } = await api.delete(`/uploads/${encodeURIComponent(fileId)}`)
      set((state) => ({
        savedUploads: state.savedUploads.filter((u) => u.file_id !== fileId),
        storageUsage: data?.usage ?? state.storageUsage,
        savedUploadsError: null,
      }))
      if (get().fileId === fileId) get().clearData()
      return data
    } catch (err) {
      set({
        savedUploadsError: messageFrom(err, 'Could not delete this upload. Please try again.'),
      })
      throw err
    }
  },

  /**
   * Fetch the original bytes of one owned saved upload. The caller turns the
   * returned Blob into a browser download, so the auth token travels on the
   * same backend request as every other saved-upload call.
   */
  downloadSavedUpload: async (fileId) => {
    try {
      const { data } = await api.get(`/uploads/${encodeURIComponent(fileId)}/download`, {
        responseType: 'blob',
      })
      set({ savedUploadsError: null })
      return data
    } catch (err) {
      const detail = err?.response?.data?.detail
      const fallback =
        err?.response?.status === 404
          ? 'This file is no longer available. Upload it again to continue.'
          : 'Could not download this file. Please try again.'
      set({
        savedUploadsError:
          typeof detail === 'string' && detail.trim() ? detail : fallback,
      })
      throw err
    }
  },

  /** Clear per-account state on sign-out / account deletion (shared browser). */
  resetSession: () => {
    savedUploadsSeq += 1
    get().clearData()
    set({
      savedUploads: [],
      storageUsage: null,
      savedUploadsLoading: false,
      savedUploadsError: null,
      cloudStorageEnabled: false,
      uploadErrors: [],
      mappingWarnings: [],
      pendingMapping: null,
    })
  },

  clearData: () =>
    set({
      data: null,
      error: null,
      fileId: null,
      filename: '',
      validationMessage: '',
      uploadErrors: [],
      mappingPreview: null,
      caReport: null,
      ledgerPage: null,
      dateRange: null,
      optionalFields: [],
      aiNotice: null,
      pipelineTimings: null,
      dynamicSchema: null,
      aiNarratives: {},
      aiSource: 'skipped',
      aiInsightNotice: null,
      aiInsightReasonCode: null,
      query: { ...INITIAL_QUERY },
      dimensions: [],
      chartData: null,
      heatmapData: null,
      insights: null,
      inventory: null,
      forecast: null,
      drillSelection: null,
      drillLedger: null,
    }),

  // ── Query state (shared by every Pro request) ──────────────────────────
  query: { ...INITIAL_QUERY },

  /** Merge a partial change into the query (e.g. just the filters). */
  setQuery: (partial) => set((state) => ({ query: { ...state.query, ...partial } })),

  resetFilters: () =>
    set((state) => ({
      query: { ...state.query, filters: {}, timeFilter: state.query.timeFilter === 'custom' ? 'all' : state.query.timeFilter, startDate: null, endDate: null },
    })),

  // ── Dimensions available in the current file ───────────────────────────
  dimensions: [],
  extraMeasures: [],
  extraRegistry: {},
  dimensionsLoading: false,

  fetchDimensions: async (fileId) => {
    const signal = freshSignal('dimensions')
    set({ dimensionsLoading: true })
    try {
      const { data } = await api.get(`/analytics/${fileId}/dimensions`, { signal })
      if (!isLatestSignal('dimensions', signal)) return
      set({
        dimensions: data.dimensions ?? [],
        dateRange: data.date_range ?? get().dateRange,
        optionalFields: data.optional_measures ?? get().optionalFields,
        extraMeasures: data.extra_measures ?? [],
        extraRegistry: data.extra_registry ?? {},
        dimensionsLoading: false,
      })
      return data
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('dimensions', signal)) return
      // A missing dimensions call must not block the dashboard: the filter panel
      // simply shows nothing to filter on.
      set({ dimensions: [], extraMeasures: [], extraRegistry: {}, dimensionsLoading: false })
    }
  },

  /**
   * Search one dimension using the current staged filters. The backend excludes
   * the dimension being edited from the context, which makes Category ↔ Item
   * cascading deterministic and makes Invoice No search work beyond the initial
   * 200-value metadata preview.
   */
  fetchDimensionOptions: async (fileId, request) => {
    const key = `dimension-options:${request?.dimension ?? 'unknown'}`
    const signal = freshSignal(key)
    try {
      const { data } = await api.post(`/analytics/${fileId}/dimensions/options`, request, { signal })
      if (!isLatestSignal(key, signal)) return null
      return data
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal(key, signal)) return null
      throw err
    }
  },

  // ── KPIs / trend / top items / categories / dead stock ────────────────
  /**
   * Pro summary fetch. Sends the full query body so filters and custom ranges
   * apply to every number on the page.
   */
  fetchAnalytics: async (fileId, query = get().query) => {
    const signal = freshSignal('summary')
    set({ isLoading: true, error: null, validationMessage: 'Loading analytics...' })

    try {
      const { data } = await api.post(`/analytics/${fileId}/summary`, buildQueryBody(query), { signal })
      if (!isLatestSignal('summary', signal)) return
      // A fresh object graph guarantees new references, so memoised chart
      // components actually re-render when the numbers change.
      set((state) => ({
        data: {
          ...data,
          summary: data.summary
            ? {
                ...data.summary,
                revenue: { ...data.summary.revenue },
                profit: { ...data.summary.profit },
                cost: { ...data.summary.cost },
                units_sold: { ...data.summary.units_sold },
                unique_items_sold: { ...data.summary.unique_items_sold },
              }
            : data.summary,
        },
        isLoading: false,
        refreshKey: state.refreshKey + 1,
        validationMessage: '',
      }))
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('summary', signal)) return
      set({
        error: messageFrom(err, 'Failed to load dashboard. Please retry.'),
        isLoading: false,
        validationMessage: '',
      })
    }
  },

  // ── Chart studio ──────────────────────────────────────────────────────
  chartData: null,
  chartLoading: false,
  chartError: null,

  fetchChartData: async (fileId, query, { dimension, measure, topN = 10 }) => {
    const signal = freshSignal('chart')
    set({ chartLoading: true, chartError: null })
    try {
      const { data } = await api.post(
        `/analytics/${fileId}/chart-data`,
        { ...buildQueryBody(query), dimension, measure, top_n: topN },
        { signal },
      )
      if (!isLatestSignal('chart', signal)) return
      set({ chartData: data, chartLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('chart', signal)) return
      set({ chartError: messageFrom(err, 'Could not build that chart.'), chartLoading: false })
    }
  },

  heatmapData: null,
  heatmapLoading: false,

  fetchHeatmap: async (fileId, query, measure = 'revenue') => {
    const signal = freshSignal('heatmap')
    set({ heatmapLoading: true })
    try {
      const { data } = await api.post(
        `/analytics/${fileId}/heatmap`,
        { ...buildQueryBody(query), measure },
        { signal },
      )
      if (!isLatestSignal('heatmap', signal)) return
      set({ heatmapData: data, heatmapLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('heatmap', signal)) return
      set({ heatmapLoading: false })
    }
  },

  // ── Feature 1: insights ───────────────────────────────────────────────
  insights: null,
  insightsLoading: false,

  /**
   * The deterministic insights, unchanged and always fetched the same way.
   *
   * Kept separate from `fetchAiInsights` below because it is the correctness
   * guarantee: every figure in it is computed by `insights_engine`, so it works
   * with the whole AI tier switched off and is what every other widget's
   * numbers are reconciled against.
   */
  fetchInsights: async (fileId, query = get().query) => {
    const signal = freshSignal('insights')
    set({ insightsLoading: true, insights: null })
    try {
      const { data } = await api.post(`/analytics/${fileId}/insights`, buildQueryBody(query), { signal })
      if (!isLatestSignal('insights', signal)) return
      set({ insights: data, insightsLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('insights', signal)) return
      set({ insights: null, insightsLoading: false })
    }
  },

  // ── Opt-in AI: same findings, nicer wording ───────────────────────────
  aiNarratives: {},
  aiSource: 'skipped',
  aiInsightNotice: null,
  aiInsightReasonCode: null,

  /**
   * The same findings plus AI-written wording, where every figure in that
   * wording traces back to the insight's own metrics.
   *
   * This is a *superset* of `fetchInsights`, not a replacement, so it is called
   * in addition to it rather than instead of it: if this request fails the
   * dashboard still has the deterministic sentences, and no number that the
   * engine did not compute is ever shown.
   */
  fetchAiInsights: async (fileId, query = get().query) => {
    const signal = freshSignal('ai-insights')
    set({ aiInsightLoading: true, aiNarratives: {} })
    try {
      const { data } = await api.post(
        `/analytics/${fileId}/ai-insights`,
        { ...buildQueryBody(query), ai_consent: get().aiConsent },
        { signal },
      )
      if (!isLatestSignal('ai-insights', signal)) return
      set({
        aiNarratives: verifiedNarratives(data?.ai_text),
        aiSource: data?.ai_source ?? 'skipped',
        aiInsightNotice: data?.ai_notice ?? null,
        aiInsightReasonCode: data?.ai_reason_code ?? null,
        aiInsightElapsedMs: data?.ai_elapsed_ms ?? 0,
        aiInsightLoading: false,
      })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('ai-insights', signal)) return
      // Loses wording only. The insights themselves came from the other call
      // and are untouched, so there is nothing to recover here.
      set({ aiNarratives: {}, aiInsightNotice: null, aiInsightReasonCode: null, aiInsightLoading: false })
    }
  },

  aiInsightLoading: false,
  aiInsightElapsedMs: 0,

  // ── Dynamic schema: what this particular file can be asked ────────────
  dynamicSchema: null,
  schemaLoading: false,

  /**
   * Ask the server which cards, charts, dimensions and measures *this* file can
   * actually produce, each flagged unavailable with the reason when it isn't.
   *
   * Purely additive: it carries no business figures, so it cannot disagree with
   * the numbers already on the page. A failure is swallowed on purpose — a file
   * whose mapping is not confirmed yet answers 409, and the dashboard must not
   * fall over because an optional panel could not load.
   */
  fetchSchema: async (fileId) => {
    const signal = freshSignal('schema')
    set({ schemaLoading: true })
    try {
      const { data } = await api.post(`/analytics/${fileId}/schema`, null, { signal })
      if (!isLatestSignal('schema', signal)) return null
      set({ dynamicSchema: data, schemaLoading: false })
      return data
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('schema', signal)) return
      set({ dynamicSchema: null, schemaLoading: false })
    }
  },

  // ── Feature 3: inventory ──────────────────────────────────────────────
  inventory: null,
  inventoryLoading: false,

  fetchInventory: async (fileId, query = get().query) => {
    const signal = freshSignal('inventory')
    set({ inventoryLoading: true })
    try {
      const { data } = await api.post(`/analytics/${fileId}/inventory`, buildQueryBody(query), { signal })
      if (!isLatestSignal('inventory', signal)) return
      set({ inventory: data, inventoryLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('inventory', signal)) return
      set({ inventory: null, inventoryLoading: false })
    }
  },

  // ── Feature 2: forecast ───────────────────────────────────────────────
  forecast: null,
  forecastLoading: false,
  forecastHorizon: 14,

  setForecastHorizon: (horizon) => set({ forecastHorizon: horizon }),

  fetchForecast: async (fileId, query = get().query, horizon = get().forecastHorizon) => {
    const signal = freshSignal('forecast')
    set({ forecastLoading: true })
    try {
      const { data } = await api.post(
        `/analytics/${fileId}/forecast`,
        { ...buildQueryBody(query), horizon },
        { signal },
      )
      if (!isLatestSignal('forecast', signal)) return
      set({ forecast: data, forecastLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('forecast', signal)) return
      set({ forecast: null, forecastLoading: false })
    }
  },

  // ── CA-style financial report (P&L + category ledger) ─────────────────
  caReport: null,
  caReportLoading: false,
  caReportError: null,

  fetchCAReport: async (fileId, query = get().query) => {
    const signal = freshSignal('report')
    set({ caReportLoading: true, caReportError: null })
    try {
      const { data } = await api.post(`/analytics/${fileId}/report`, buildQueryBody(query), { signal })
      if (!isLatestSignal('report', signal)) return
      set({ caReport: data, caReportLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('report', signal)) return
      set({ caReportError: messageFrom(err, 'Failed to load the financial report.'), caReportLoading: false })
    }
  },

  // ── Detailed transaction ledger (paginated) ───────────────────────────
  ledgerPage: null,
  ledgerLoading: false,
  ledgerError: null,

  fetchLedgerPage: async (fileId, { query = get().query, page = 1, pageSize = 50 } = {}) => {
    const signal = freshSignal('ledger')
    set({ ledgerLoading: true, ledgerError: null })
    try {
      const { data } = await api.post(
        `/analytics/${fileId}/ledger`,
        { ...buildQueryBody(query), page, page_size: pageSize },
        { signal },
      )
      if (!isLatestSignal('ledger', signal)) return
      set({ ledgerPage: data, ledgerLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('ledger', signal)) return
      set({ ledgerError: messageFrom(err, 'Failed to load the transaction ledger.'), ledgerLoading: false })
    }
  },

  // ── Feature 5: drill-down ─────────────────────────────────────────────
  drillSelection: null,
  drillLedger: null,
  drillLoading: false,

  closeDrillDown: () => set({ drillSelection: null, drillLedger: null }),

  /**
   * Open the drill-down for one chart group.
   *
   * Category/item/branch-style groups become an extra filter. Time groups can't
   * be filtered that way (the server rejects time dimensions as filters, by
   * design), so a clicked day or month becomes a custom date range instead —
   * which is the same thing expressed correctly.
   */
  openDrillDown: async (fileId, { dimension, point, page = 1 }) => {
    if (!point) return
    const baseQuery = get().query
    const query = { ...baseQuery, filters: { ...baseQuery.filters } }

    if (dimension === 'day') {
      query.timeFilter = 'custom'
      query.startDate = point.label
      query.endDate = point.label
    } else if (dimension === 'month') {
      // "2026-07" → the whole of that month.
      const [year, month] = point.label.split('-').map(Number)
      const lastDay = new Date(year, month, 0).getDate()
      query.timeFilter = 'custom'
      query.startDate = `${point.label}-01`
      query.endDate = `${point.label}-${String(lastDay).padStart(2, '0')}`
    } else if (dimension === 'weekday') {
      // A weekday isn't a contiguous range and isn't a filterable column, so
      // there is nothing honest to drill into here.
      return
    } else {
      query.filters[dimension] = [point.label]
    }

    const signal = freshSignal('drill')
    set({ drillSelection: { ...point, dimension }, drillLoading: true, drillLedger: null })

    try {
      const { data } = await api.post(
        `/analytics/${fileId}/ledger`,
        { ...buildQueryBody(query), page, page_size: 25 },
        { signal },
      )
      if (!isLatestSignal('drill', signal)) return
      set({ drillLedger: data, drillLoading: false })
    } catch (err) {
      if (isCancelled(err) || !isLatestSignal('drill', signal)) return
      set({ drillLoading: false })
    }
  },
}))

export default useSalesStore
