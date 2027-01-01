# SENOVA AI Dashboard

Retail sales analytics for Indian MSMEs. Upload a CSV or Excel export from any billing tool (Tally, Marg, Shopify, a custom POS, a plain spreadsheet). SENOVA works out the column layout, validates the rows, and gives you KPIs, charts, insights, a forecast, inventory intelligence and a CA-style financial report you can export as a PDF.

![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?logo=fastapi&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)
![Firebase](https://img.shields.io/badge/Auth-Firebase-FFCA28?logo=firebase&logoColor=black)

## Table of contents

1. [Key features](#1-key-features)
2. [How it works](#2-how-it-works)
3. [Tech stack](#3-tech-stack)
4. [Repository layout](#4-repository-layout)
5. [Getting started](#5-getting-started)
6. [Configuration](#6-configuration)
7. [AI column understanding and privacy](#7-ai-column-understanding-and-privacy)
8. [API reference](#8-api-reference)
9. [Frontend routes](#9-frontend-routes)
10. [Testing](#10-testing)
11. [Sample data](#11-sample-data)
12. [Deployment](#12-deployment)
13. [Security model](#13-security-model)
14. [Documentation index](#14-documentation-index)
15. [Troubleshooting](#15-troubleshooting)

---

## 1. Key features

| Area | What you get |
|---|---|
| **Flexible upload** | CSV (comma or semicolon) and `.xlsx`. No fixed template. Columns are auto-mapped, and the user confirms or corrects the mapping before any analysis runs. |
| **Two-field minimum** | Upload needs only **Date + Line Total**, or **Date + Quantity + Selling Price**. Category, Item, Cost Price, Discount, Tax, Stock and others are optional. When a field is missing, the app shows `Not available: needs <field>` instead of a fake ₹0. |
| **Extra columns** | Unmapped columns (up to 30) are classified automatically as extra measures, extra filter dimensions, or stored-only. PII-like columns are never exposed as a filter or metric. |
| **Partial success** | Bad rows (impossible dates, zero quantity, non-numeric prices) are reported with row-level errors. Every valid row is still analysed. |
| **Dashboard** | KPI tiles with period-over-period trend, Chart Studio (8 views, any measure by any dimension), a weekday heatmap, top items, dead stock, discount vs margin. |
| **Filters** | Date presets, custom range, and multi-select on every dimension. Server-side searchable options, Category and Item cascade, `Apply` to commit. |
| **Drill-down** | Click a bar, slice, tile or row to see the transactions behind it. |
| **Insights** | Statistical insight cards: revenue anomaly, movers, margin leak, concentration, weekday timing, dead stock. Every number is computed in Pandas. |
| **Forecast** | 7, 14 and 30-day projection with an 80% band and a backtested accuracy score. |
| **Inventory** | Velocity, ABC class, ageing and reorder priority. Days of cover and capital locked when a stock column is mapped. |
| **Financial report** | Profit & Loss, category ledger and a paginated transaction register. PDF export with real text and tables, not a screenshot. |
| **Mapping memory** | Approved mappings are remembered per user, so a repeat export of the same template maps instantly. |
| **Saved uploads** | Confirmed uploads persist in private Cloudflare R2 storage with metadata in D1, so they survive Render restarts, closed tabs and device changes. 25 MB quota per verified email account; files are never auto-deleted. |
| **Optional AI** | Off by default. A local model (Tier 1) handles most columns. Gemini (Tier 2) runs only if the operator enables it **and** the user consents on that upload. See [section 7](#7-ai-column-understanding-and-privacy). |
| **Auth** | Google and email/password sign-in, email verification, branded password-reset email, self-service account deletion. |
| **UI** | Dark and light themes, density switch, command palette, responsive layout. |

---

## 2. How it works

```
Sign in (Firebase)
      |
      v
POST /upload/                    Save file bound to the caller, return a best-guess column mapping
      |
      |-- (optional) POST /upload/{id}/tier2          Ask Gemini about ambiguous columns (needs consent)
      |-- (optional) POST /upload/{id}/column-notes   User notes to resolve a column
      v
POST /upload/{id}/confirm-mapping   Validate every row, persist the mapping, return counts + date range
      |                             (confirmed uploads are saved to Cloudflare R2 + D1 here)
      |
      v
Dashboard   <--  /analytics/{id}/...   summary, charts, insights, forecast, inventory, report, PDF

GET /uploads/ · DELETE /uploads/{id}   List saved uploads + quota; delete one saved upload
```

When a user confirms a column mapping, the backend writes the raw CSV/XLSX to a private
Cloudflare R2 bucket and the metadata (owner, filename, size, mapping, timestamps) to
Cloudflare D1. Local `UPLOAD_DIR` is only a short-lived cache: if Render restarts or the
local sweep removed the file, the next request restores it from R2 after checking ownership.

Principles the code follows:

- **AI never produces a number.** Every figure comes from Pandas. AI only names columns, and optionally rewords an insight sentence. Each number in reworded text is checked against the computed metrics (`number_guard.py`).
- **No silent guessing.** Two columns that could fill one role (for example `Rate` and `MRP`) are never auto-merged. The user chooses.
- **Time windows follow the data.** "Latest day" means the file's own max date, not the computer clock.
- **Ownership on every read.** A file belongs to the user who uploaded it. Anyone else gets a 404.

---

## 3. Tech stack

**Frontend** (`frontend/`)

| Library | Purpose |
|---|---|
| React 18, Vite 6 | UI and build |
| Tailwind CSS 3 | Styling with CSS-variable design tokens |
| Zustand | State (sales data, theme, density) |
| Recharts | Charts |
| React Router 6 | Routing, code-split pages |
| Firebase SDK | Sign-in and ID tokens |
| Axios | HTTP client with token-refresh interceptor |
| motion, react-helmet-async | Animation, page titles |
| Vitest, Testing Library, jsdom | Tests |

**Backend** (`backend/`)

| Library | Purpose |
|---|---|
| FastAPI, Uvicorn | API server |
| Pandas, openpyxl | Parsing, validation, all analytics |
| Pydantic 2 | Request and response schemas |
| firebase-admin | ID-token verification |
| ReportLab | PDF reports |
| FastEmbed, ONNX Runtime | Tier 1 local column classifier |
| httpx | Tier 2 Gemini client |
| SendGrid | Password-reset email |
| boto3, httpx | Cloudflare R2 (S3-compatible API) and D1 (REST API) for saved uploads |
| SQLite (stdlib) | Local fallback mapping memory; D1-backed when cloud storage is enabled |
| pytest | Tests |

---

## 4. Repository layout

```
SENOVA-AI-Dashboard/
├── backend/
│   ├── app/
│   │   ├── main.py                  FastAPI app, CORS, routers, upload-cleanup task
│   │   ├── core/config.py           Environment configuration
│   │   ├── api/routes/              upload, uploads, analytics, auth, mapping_memory
│   │   ├── models/schemas.py        Pydantic models
│   │   ├── services/                Analytics, AI pipeline, reports (see below)
│   │   ├── utils/                   data_validator, column_dictionary, auth_verifier, safe_json
│   │   ├── data/column_dictionary.json
│   │   └── assets/                  Logo used in PDFs
│   ├── scripts/                     Dictionary build, audit and evaluation tools
│   ├── tests/                       pytest suite
│   ├── .env.example
│   ├── requirements.txt / requirements-dev.txt
│   └── pytest.ini
├── frontend/
│   ├── src/
│   │   ├── pages/                   Login, Signup, ForgotPassword, ResetPasswordConfirm,
│   │   │                            VerifyEmail, Upload, Dashboard
│   │   ├── components/
│   │   │   ├── upload/              Dropzone, mapping screen, AI consent, clarification dialogs
│   │   │   ├── dashboard/           KPIs, filters, insights, inventory, forecast, P&L, ledger
│   │   │   ├── charts/              Chart Studio, trend, bar, heatmap
│   │   │   └── common/              Auth guards, command palette, theme/density toggles
│   │   ├── store/                   useSalesStore, useThemeStore, useDensityStore
│   │   ├── services/                api.js (Axios), firebase.js
│   │   └── routes/AppRoutes.jsx
│   ├── vite.config.js               Dev proxy (/api), Vitest config
│   ├── vercel.json
│   └── .env.example
├── docs/                            Project documentation (see section 14)
├── TESting/                         Large-file performance samples
├── testing2/                        Six real-world export-format fixtures
├── validation/verify_fixture.py     Independent check of the C2 fixture numbers
├── SENOVA_real_world_header_starter_pack/   Verified real-world header list used for the dictionary
└── *.md, *.py at root               Phase and change notes, PDF/deck generators
```

Key backend services (`backend/app/services/`):

| Module | Role |
|---|---|
| `sales_calculations.py` | Core aggregations: KPIs, P&L, ledger, dead stock |
| `query_engine.py` | Filters, chart aggregation, dimension options |
| `dynamic_schema.py` | Reports what a given file can be sliced by |
| `extra_columns.py` | Classifies unmapped columns |
| `insights_engine.py`, `forecasting.py`, `inventory_intel.py`, `discount_calculations.py` | Insights, forecast, inventory, discount analysis |
| `column_understanding.py` | Runs the column pipeline end to end |
| `tier1_classifier.py`, `embedder.py`, `column_catalog.py` | Tier 1 local classification |
| `ambiguity_engine.py` | Rules that settle ambiguous columns from value evidence |
| `tier2_gemini.py`, `tier2_cooldown.py`, `ai_cache.py` | Optional Gemini stage, rate cooldown, result cache |
| `pii_mask.py`, `number_guard.py`, `note_sanitizer.py` | Privacy masking and AI output checks |
| `mapping_memory.py` | Per-user mapping memory — D1 when cloud storage is enabled, local SQLite otherwise |
| `cloud_storage.py` | Cloudflare R2 (raw bytes) + D1 (upload metadata, mapping memory) client and quota enforcement |
| `file_handler.py`, `frame_cache.py` | Local upload cache, ownership checks, R2 restore-on-demand, in-memory frame cache |
| `pdf_report.py` | PDF generation |
| `email_service.py` | SendGrid reset email |

---

## 5. Getting started

### Prerequisites

- Python 3.10 or newer
- Node.js 18 or newer (20 recommended) and npm
- A Firebase project with Google and Email/Password sign-in enabled (or use `DISABLE_AUTH=true` for local work)

### 5.1 Backend

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1          # macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
pip install -r requirements-dev.txt   # only if you will run tests
copy .env.example .env                # macOS/Linux: cp .env.example .env
uvicorn app.main:app --reload --port 8000
```

- API: http://127.0.0.1:8000
- Interactive docs: http://127.0.0.1:8000/docs
- Health check: http://127.0.0.1:8000/health

The first upload downloads the FastEmbed model (about 0.2 GB) into `fastembed_cache/`. Set `FASTEMBED_ENABLED=false` to skip it.

### 5.2 Frontend

```powershell
cd frontend
npm install
copy .env.example .env                # fill in the Firebase web config
npm run dev
```

Open http://localhost:5173. Leave `VITE_API_URL` empty in development. The Vite dev server forwards `/api/*` to `http://127.0.0.1:8000`.

### 5.3 Local development without Firebase credentials

In `backend/.env` set:

```
ENV=development
DISABLE_AUTH=true
```

The backend then treats every request as `dev-user@localhost`. The frontend still needs a signed-in Firebase user to pass its route guard, so for a full local run configure the frontend Firebase values too. The backend refuses to start if `DISABLE_AUTH=true` and `ENV=production`.

---

## 6. Configuration

Copy each `.env.example` to `.env`. Never commit `.env`.

### Backend (`backend/.env`)

| Variable | Default | Purpose |
|---|---|---|
| `ENV` | `development` | Set `production` on real deployments. Blocks `DISABLE_AUTH`. |
| `CORS_ORIGINS` | Vite localhost origins | Comma-separated allowed frontend origins. Add your production domain. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | empty | Whole service-account JSON on one line. Use on hosted platforms. |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | `./firebase-service-account.json` | Service-account file path for local use. |
| `FIREBASE_PROJECT_ID` | `senova-dashboard` | Token audience check. |
| `DISABLE_AUTH` | `false` | Local development only. |
| `UPLOAD_DIR` | `temp_uploads` | Local cache directory for in-flight and restored uploads. |
| `MAX_UPLOAD_SIZE_MB` | `50` | Per-file upload size cap on preview. The 25 MB account quota usually binds first. |
| `UPLOAD_TTL_MINUTES` | `120` | Age after which locally cached copies are swept. Saved uploads in Cloudflare are never auto-deleted; they restore on demand. |
| `UPLOAD_SWEEP_INTERVAL_MINUTES` | `30` | How often the local cache cleanup runs. |
| `CLOUD_STORAGE_ENABLED` | `false` in `.env.example` | Enables durable Cloudflare storage. Also auto-enables when every credential below is present; an explicit `true`/`false` wins. |
| `STORAGE_QUOTA_MB` | `25` | Storage quota for raw upload bytes per verified email account. Exceeding it rejects the new upload with `413`; existing files stay. |
| `CLOUDFLARE_ACCOUNT_ID` | empty | Cloudflare account id. |
| `CLOUDFLARE_API_TOKEN` | empty | Cloudflare API token with **D1: Edit** and **Workers R2 Storage: Edit** permissions. Used for D1 REST queries. Keep it in env only. |
| `CLOUDFLARE_D1_DATABASE_ID` | empty | D1 database UUID. Tables (`uploads`, `mapping_memory`) are created automatically on first use. |
| `CLOUDFLARE_R2_BUCKET` | `senova-user-data` | Private R2 bucket for raw upload bytes. Never make it public. |
| `CLOUDFLARE_R2_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` | Optional override for the S3-compatible endpoint. |
| `CLOUDFLARE_R2_ACCESS_KEY_ID` | empty | R2 S3 Access Key ID — the Cloudflare API token's **Token ID**. |
| `CLOUDFLARE_R2_SECRET_ACCESS_KEY` | empty | R2 S3 Secret Access Key — **SHA-256 hex digest of the API token value**. Keep it in env only. |
| `FRAME_CACHE_MAX_ENTRIES` | `3` | Parsed-file cache size. Keep low on small hosts. |
| `FRAME_CACHE_MAX_ROWS` | `120000` | Row cap for cached frames. |
| `SENDGRID_API_KEY` | empty | Needed to send password-reset email. |
| `SENDER_EMAIL` | `noreply@yourdomain.com` | From address. Must be a SendGrid-authenticated domain. |
| `APP_DOMAIN` | `http://localhost:5173` | Frontend base URL used in reset links. |
| `AI_ASSIST_ENABLED` | `false` | Master switch for Gemini (Tier 2). |
| `GEMINI_API_KEY` | empty | Gemini key. Keep it in `.env` only. |
| `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL` | see `.env.example` | Primary and fallback model ids. |
| `GEMINI_TIMEOUT_SECONDS`, `GEMINI_MAX_RETRIES`, `GEMINI_TOTAL_BUDGET_SECONDS` | `10`, `2`, `15` | Per-attempt timeout, retries, hard ceiling for the stage. |
| `FASTEMBED_ENABLED` | `true` | Set `false` on low-memory hosts. Tier 1 falls back to the alias map. |
| `FASTEMBED_MODEL` | multilingual MiniLM | Local embedding model. Use only ids FastEmbed supports. |
| `FASTEMBED_CACHE_PATH` | `fastembed_cache` | Model download location. |
| `HIGH_CONF_THRESHOLD` | `0.80` | Tier 1 accepts a column at or above this score. |
| `AMBIGUITY_MARGIN` | `0.05` | Top-two labels closer than this go to Tier 2. |
| `TIER1_HEADER_WEIGHT`, `TIER1_STATS_WEIGHT` | `0.7`, `0.3` | Score blend. Must sum to 1. |

### Frontend (`frontend/.env`)

| Variable | Purpose |
|---|---|
| `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID` | Firebase web config. Safe to expose client-side. |
| `VITE_API_URL` | Backend origin. Empty in development, set to the deployed backend URL in production. Baked in at build time. |

---

## 7. AI column understanding and privacy

Column mapping runs in tiers. Each tier only handles what the previous one could not settle.

| Tier | Where it runs | What it does | Data sent out |
|---|---|---|---|
| Alias map and dictionary | Local | Exact and fuzzy header matches from `column_dictionary.json` and the alias map | None |
| **Tier 1** | Local (FastEmbed) | Blends header similarity (70%) with value-shape fit (30%). Accepts a column at 0.80 confidence with a clear margin over the runner-up. | None |
| Evidence rules | Local | Settles ambiguous columns from the data, for example `Rate x Quantity = Line Total`, GST slab values, repeated invoice totals | None |
| **Tier 2** | Gemini | Resolves what is still ambiguous | Header, dtype, aggregate stats, and masked samples only where allowed |

Tier 2 runs only when **all three** are true: `AI_ASSIST_ENABLED=true`, the user gave consent on that upload, and `GEMINI_API_KEY` is set. With any one off, no HTTP client is created.

What is masked, enforced in `pii_mask.py` regardless of what the browser sends:

- Customer, name and remarks columns, and any unidentified text column, send **no values**.
- Emails become `[email]`, Indian phone numbers become `[phone]`, and runs of nine or more digits become `[number]`.
- The full dataset is never sent.

If any AI step fails, the upload continues with those columns marked unmapped. The dashboard never fails because of an AI call.

---

## 8. API reference

Every route except `/health` and `/auth/forgot-password` requires `Authorization: Bearer <firebase-id-token>`. Full request and response shapes are in the live docs at `/docs`.

### Platform

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness probe. Returns `status` and `ai_enabled`. |
| POST | `/auth/forgot-password` | Sends a branded reset email. Always returns the same message, so it cannot be used to discover accounts. |

### Upload

| Method | Path | Purpose |
|---|---|---|
| POST | `/upload/` | Upload a file. Returns the detected column mapping and sample rows. |
| POST | `/upload/{file_id}/tier2` | Run the optional Gemini stage on ambiguous columns. |
| POST | `/upload/{file_id}/column-notes` | Submit user notes to help resolve a column. |
| POST | `/upload/{file_id}/confirm-mapping` | Validate rows with the confirmed mapping. On success, saves the raw file to R2 and metadata/mapping to D1. Returns valid and error counts, row errors and the date range. |

### Saved uploads

Backed by Cloudflare R2 + D1; every query is scoped to the caller's verified email identity. When `cloud_enabled` is false the list endpoints return empty results and uploads stay local-only.

| Method | Path | Purpose |
|---|---|---|
| GET | `/uploads/` | List the caller's saved uploads (newest first) plus quota usage: `used_bytes`, `limit_bytes`, `file_count`, and `cloud_enabled`. |
| DELETE | `/uploads/{file_id}` | Permanently delete one owned saved upload from R2 and D1. Returns freed bytes and refreshed usage. `404` for missing or other users' files. |
| DELETE | `/uploads/account` | Permanently delete every saved upload + remembered mapping for the caller. The frontend calls this after re-authentication and before Firebase deletes the account; a Cloudflare failure answers `502` so the account is not deleted while data remains. |

`413` with `detail.code = "storage_quota_exceeded"` means adding the file would exceed the per-email quota (`STORAGE_QUOTA_MB`, default 25 MiB). `detail` also carries `used_bytes`, `limit_bytes` and `required_bytes`.

### Analytics

Classic routes take a `time_filter` of `all`, `today`, `week`, `30days` or `month`. Pro routes take an `AnalysisQuery` body with presets, custom date ranges and dimension filters.

| Method | Path | Purpose |
|---|---|---|
| GET | `/process/{file_id}` | Full analytics over the whole file. |
| GET | `/analytics/{file_id}` | Analytics for a preset window. |
| GET | `/analytics/{file_id}/report` | P&L and category ledger (preset). |
| GET | `/analytics/{file_id}/ledger` | Paginated transactions (preset). |
| GET | `/analytics/{file_id}/report.pdf` | PDF report (preset). |
| GET | `/analytics/{file_id}/dimensions` | What this file can be filtered and sliced by. |
| POST | `/analytics/{file_id}/dimensions/options` | Searchable, cascade-aware filter options. |
| POST | `/analytics/{file_id}/schema` | Dynamic schema and column coverage report. |
| POST | `/analytics/{file_id}/summary` | KPIs and summary. |
| POST | `/analytics/{file_id}/chart-data` | Chart Studio data for any measure by dimension. |
| POST | `/analytics/{file_id}/heatmap` | Weekday heatmap. |
| POST | `/analytics/{file_id}/insights` | Statistical insight cards. |
| POST | `/analytics/{file_id}/ai-insights` | Optional reworded insights, number-checked. |
| POST | `/analytics/{file_id}/inventory` | Inventory and reorder intelligence. |
| POST | `/analytics/{file_id}/forecast` | Revenue forecast. |
| POST | `/analytics/{file_id}/report` | P&L and category ledger (filtered). |
| POST | `/analytics/{file_id}/ledger` | Paginated transactions (filtered). |
| POST | `/analytics/{file_id}/report.pdf` | CA-style PDF (filtered). |
| POST | `/analytics/{file_id}/visual-report.pdf` | Visual financial PDF. |

### Mapping memory

| Method | Path | Purpose |
|---|---|---|
| GET | `/mapping-memory/` | List the caller's saved mappings. |
| DELETE | `/mapping-memory/entry` | Delete one saved header mapping. |
| DELETE | `/mapping-memory/template/{template_signature}` | Delete one template. |
| DELETE | `/mapping-memory/` | Clear all saved mappings. |

Status codes worth knowing: `404` for a file you do not own or that does not exist, `409` when the mapping has not been confirmed yet, `422` for an invalid or unauthorized dimension key.

---

## 9. Frontend routes

| Path | Guard | Page |
|---|---|---|
| `/login`, `/signup`, `/forgot-password` | Guests only | Authentication |
| `/reset-password-confirm`, `/verify-email` | Public | Reset and verification landing pages |
| `/upload` | Signed in | Dropzone, mapping confirmation, AI consent, clarification dialogs |
| `/dashboard?fileId=...` | Signed in | Overview, Inventory and Financial Report tabs |
| `/` and unknown paths | | Redirect to `/upload` |

The dashboard keeps its tab and date range in the URL, so a view can be shared or reloaded.

---

## 10. Testing

### Backend

```powershell
cd backend
pip install -r requirements-dev.txt
pytest
```

`pytest.ini` sets the import path and test directory. The suite covers the validator, calculations, API and auth routes, the AI pipeline (Tier 1, Tier 2, ambiguity engine, PII masking, number guard), mapping memory, filters, inventory and forecasting, PDF export, and an accuracy audit that re-derives published numbers independently. Gemini calls are mocked, so no key is needed.

### Frontend

```powershell
cd frontend
npm test          # vitest run
```

### Fixture check

```powershell
python validation/verify_fixture.py
```

This recomputes the expected C2 numbers from `testing2/03_electronics_shopify_orders.csv` without importing the app:

| Scenario | Transactions | Revenue | Cost | Profit |
|---|---|---|---|---|
| Latest day (17 Jun 2026) | 7 | 49,180 | 29,430 | 19,750 |
| Latest day, Category = Power | 2 | 13,893 | | |
| 2026-03-19 to 2026-04-17, Category = Power | 60 | 510,327 | 301,950 | 208,377 |

---

## 11. Sample data

| Folder | Contents |
|---|---|
| `testing2/` | Six files, six business types, six export formats (Tally garment, GST grocery, Shopify electronics, Marg pharmacy `.xlsx`, semicolon restaurant POS with 13 planted bad rows, wide footwear boutique). Generate with `testing2/generate_testing2.py`, verify with `testing2/verify_testing2.py`. See `testing2/README.md`. |
| `TESting/` | 7-day and 6-month files for date-filter behaviour, plus 25k-row, 30k-row `.xlsx` and 50k-row files for performance. See `TESting/README.md`. |
| `SENOVA_real_world_header_starter_pack/` | Verified real-world headers and their sources. |

---

## 12. Deployment

**Frontend** goes to any static host with SPA rewrites. `frontend/vercel.json` is set up for Vercel (build `npm run build`, output `dist`, all paths rewritten to `index.html`). Set the `VITE_*` variables in the host and point `VITE_API_URL` at the backend.

**Backend** needs an **always-on** Python host such as Render, Railway, Fly.io or a VPS. It cannot run on serverless platforms, because it keeps local upload caches between requests, holds in-memory analysis frames, and runs a background cleanup task. Confirmed uploads themselves are durable in Cloudflare R2 + D1, so a Render restart no longer loses them.

### Durable storage on Cloudflare (R2 + D1)

The backend stays on Render; Cloudflare is used only for storage. One private R2 bucket holds raw upload bytes and one D1 database holds upload metadata, confirmed column mappings, extra-column registries and mapping memory. The browser never talks to Cloudflare — the backend verifies the Firebase token and mediates every access.

1. Create an R2 bucket (for example `senova-user-data`) and keep it **private** (no public access / custom domain).
2. Create a D1 database (for example `senova-storage`). Tables are created automatically by `cloud_storage.ensure_schema()` on first use.
3. Create a Cloudflare API token scoped to the account with permissions **D1: Edit** and **Workers R2 Storage: Edit**.
4. Derive the R2 S3 credentials: Access Key ID = the API token's **Token ID**; Secret Access Key = the lowercase **SHA-256 hex digest of the token value**.
5. Set these environment variables on Render (never commit them):
   - `CLOUD_STORAGE_ENABLED=true`
   - `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_D1_DATABASE_ID`
   - `CLOUDFLARE_R2_BUCKET`, `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`
   - optional `CLOUDFLARE_R2_ENDPOINT`, `STORAGE_QUOTA_MB=25`

With `CLOUD_STORAGE_ENABLED=false` (or missing credentials), the app falls back to local-only uploads in `UPLOAD_DIR` — fine for tests, not durable on Render free.

Free-tier sizing, for planning: R2 includes 10 GB-month storage and no egress fees, so 25 MiB per account fits roughly 400 accounts before storage charges; D1's free tier covers far more metadata rows than that. R2 storage bytes count only the raw upload files (R2 keys are `uploads/<sha256(normalized email)>/<file_id><ext>`), and nothing is auto-deleted.

Render's free instance spins down after about 15 minutes without traffic. `.github/workflows/keep-render-awake.yml` keeps it warm by pinging `https://senova-ai-dashboard.onrender.com/health` every 5 minutes; set the repository variable `RENDER_BACKEND_URL` to override that URL. A plain `*/5` schedule is not enough because GitHub throttles scheduled workflows on free/public repositories (the old schedule fired only 3–5 times per day, leaving 6–8 hour gaps), so the workflow now runs one long-lived job that pings every 5 minutes for ~5h50m and then dispatches its own successor before GitHub's 6-hour job limit, with an hourly schedule as a watchdog. This keeps the free instance up 24/7 within Render's 750 free instance-hours per month, at no Actions cost on a public repository; a paid Render instance removes the need for the keeper entirely.

Production checklist:

- [ ] `ENV=production` and `DISABLE_AUTH` unset or `false`
- [ ] `FIREBASE_SERVICE_ACCOUNT_JSON` set as a secret (the key file is gitignored)
- [ ] `CORS_ORIGINS` includes the production frontend domain, and preview domains if used
- [ ] `APP_DOMAIN` set to the frontend URL
- [ ] `SENDGRID_API_KEY` and an authenticated `SENDER_EMAIL` if password reset email is needed
- [ ] `FRAME_CACHE_*` and `FASTEMBED_ENABLED` tuned to the host's memory (512 MB hosts: keep the cache small and consider `FASTEMBED_ENABLED=false`)
- [ ] `AI_ASSIST_ENABLED` left `false` unless you want Tier 2
- [ ] Cloudflare R2 bucket (private) + D1 database created, schema auto-applied, and `CLOUD_STORAGE_ENABLED=true` with `CLOUDFLARE_*` / `CLOUDFLARE_R2_*` set on Render
- [ ] `STORAGE_QUOTA_MB=25` (per verified email account); R2 API token limited to D1 Edit + Workers R2 Storage Edit

---

## 13. Security model

- **Authentication:** Firebase ID tokens, verified server-side with the Admin SDK on every protected route. The frontend refreshes the token automatically and retries once on a 401.
- **Ownership:** each upload is bound to its uploader. Every read re-checks it and answers 404, never 403, so the API does not confirm that another user's file exists.
- **Input handling:** `file_id` is validated against its generated format before any disk access. Only the file extension of a client filename is used. Pagination, horizon and top-N values are bounded by the schemas. Dimension keys are checked against a closed registry per file.
- **Email verification** is required for email/password accounts. Login and reset errors do not reveal whether an account exists.
- **Account deletion** needs re-authentication plus typing `DELETE`. After re-auth, the backend wipes the account's Cloudflare data (R2 objects + D1 upload/mapping rows) before Firebase deletes the identity; a cleanup failure leaves the account intact with an error shown so the user can retry.
- **Durable storage isolation:** the browser only calls the Render backend. Saved uploads are stored in a private R2 bucket under owner-hashed keys (`uploads/<sha256(normalized email)>/<file_id><ext>`) and D1 rows carry the normalized owner email; every list/get/delete is scoped to the token-verified caller. A file owned by someone else and a missing file both return `404`.
- **CORS** uses an explicit allow-list, never a wildcard.
- **Secrets** live in `.env` files and host secret stores. They are gitignored; Cloudflare API/R2 credentials are only ever read from backend env variables.
- **Data retention:** local cached copies are swept from `UPLOAD_DIR` after `UPLOAD_TTL_MINUTES`; this is cache cleanup only. Saved uploads (R2 bytes + D1 metadata) are never auto-deleted. They are removed only when the user deletes a saved upload or deletes their account. The quota is 25 MiB (`STORAGE_QUOTA_MB`) per verified email account; a new upload that would exceed it is rejected with `413` and existing files remain. Mapping memory stores only a template signature, a normalized header, the canonical field and a timestamp — no cell values and no PII.

---

## 14. Documentation index

Deeper references live in `docs/` (see `docs/README.md`):

| Document | Covers |
|---|---|
| `PROJECT_OVERVIEW.md` | Product background, user flow, early structure |
| `ARCHITECTURE.md` | API contracts, formulas, state management |
| `PRO_UPGRADE.md` | Insights, forecasting, inventory, filters, chart engine |
| `UI_ACCURACY_PASS.md` | Design-system rebuild and the number audit |
| `SESSION_2026-07-31_AUTH_SYSTEM.md` | Authentication system build |
| `PDF_REPORT_README.md`, `../README_PDF_ARCHITECTURE.md` | PDF pipeline |
| `CHANGELOG-UI-REDESIGN.md`, `CHANGELOG_SESSION.md`, `UPGRADES.md` | Changelogs and planned work |

Root-level notes:

| File | Covers |
|---|---|
| `CHANGES.md`, `PHASE1_CORRECTION_SUMMARY.md`, `PHASE1_CORRECTED_REPLACEMENT_README.md` | Phase 1: two-field upload rule and extra-column handling |
| `C2_CHANGELOG.md`, `C2_UI_RESTORE_NOTES.txt` | C2: filters and UI |
| `SENOVA_Phased_Dictionary_Improvement_Execution_Playbook.pdf` | Dictionary improvement plan |

Some older documents in `docs/` still describe the original six-required-column model and the earlier `/upload`-style dev proxy. Where they disagree with this README, this README and the code are current.

### C2 filter design decisions

1. Filter selection is staged in the drawer. Only `Apply` commits a new query.
2. The time window is resolved against the full file before dimension filters, so "Latest day" keeps its meaning when a category had no sale that day.
3. Item and Invoice No options load through a dedicated POST endpoint, so search works past the old 200-value cap.
4. Category and Item option queries exclude the dimension being edited but keep the other staged filters, which gives true two-way cascading.
5. The empty state uses an explicit `row_count`, not revenue equal to zero.
6. Request cancellation is paired with a latest-request guard so a stale response cannot overwrite a newer one.
7. The drawer renders through a portal so `position: fixed` is not trapped by sticky or transformed ancestors.

---

## 15. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Backend exits with `DISABLE_AUTH cannot be true when ENV=production` | Remove `DISABLE_AUTH` or set it to `false`, and configure Firebase credentials. |
| `401` on every request | Missing or wrong Firebase service account. Check `FIREBASE_SERVICE_ACCOUNT_*` and `FIREBASE_PROJECT_ID`. |
| Browser CORS error | Add the frontend origin to `CORS_ORIGINS`. |
| Reloading `/upload` in dev shows an API error | Make sure `VITE_API_URL` is empty so requests go through the `/api` proxy. |
| `409` from analytics routes | The mapping has not been confirmed. Finish the mapping screen first. |
| `404` for a file you just uploaded | If you confirmed the mapping, the saved upload was deleted, belongs to a different signed-in user, or cloud storage is temporarily unreachable (check backend logs). Unconfirmed previews expire from the local cache after `UPLOAD_TTL_MINUTES`. |
| `413` with `storage_quota_exceeded` | The account's saved uploads reach `STORAGE_QUOTA_MB` (25 MB). Delete a saved upload on `/upload` to free space — nothing is auto-deleted. Existing files are untouched. |
| Saved uploads section never appears or list is empty after a restart | `CLOUD_STORAGE_ENABLED` is false or Cloudflare credentials are missing on the backend. `GET /uploads/` reports `cloud_enabled`. Check the Cloudflare env vars on Render. |
| Saved upload restore fails with a Cloudflare/D1 error | Verify `CLOUDFLARE_D1_DATABASE_ID`, bucket name, token permissions (D1: Edit + Workers R2 Storage: Edit), and that the R2 Access Key ID is the token ID with the SHA-256 hex of the token value as secret. |
| First upload is slow | FastEmbed is downloading its model. Wait, or set `FASTEMBED_ENABLED=false`. |
| Out-of-memory on a small host | Lower `FRAME_CACHE_MAX_ENTRIES` and `FRAME_CACHE_MAX_ROWS`, and disable FastEmbed. |
| Password reset email never arrives | Set `SENDGRID_API_KEY` and a `SENDER_EMAIL` on an authenticated domain. Without them the frontend falls back to Firebase's own email. |
| AI notice never appears | Expected when `AI_ASSIST_ENABLED=false` or no `GEMINI_API_KEY`. `/health` reports `ai_enabled`. |
