import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Helmet } from 'react-helmet-async'
import { motion } from 'motion/react'

import {
  auth,
  signOut,
  updateUserDisplayName,
} from '../services/firebase'
import useSalesStore from '../store/useSalesStore'
import { displayIdentifier } from '../utils/authValidation'
import { accountProviderLabel, accountVerificationLabel, isGoogleUser } from '../utils/account'
import { formatAccountDate } from '../utils/fileFormat'
import { friendlyAuthError } from '../utils/friendlyAuthError'
import { requestPasswordResetEmail } from '../utils/passwordReset'
import DeleteAccountDialog from '../components/common/DeleteAccountDialog'
import Icon from '../components/common/Icon'
import Spinner from '../components/common/Spinner'
import UserAvatar from '../components/common/UserAvatar'
import StorageMeter from '../components/upload/StorageMeter'
import SavedUploadsPanel from '../components/upload/SavedUploadsPanel'

const EASE = [0.16, 1, 0.3, 1]

/**
 * Profile & account — the signed-in user's single place for who they are,
 * how they sign in, storage usage and recent saved files.
 *
 * Identity (display name, email, provider, verification, timestamps) comes
 * from the Firebase user that AuthGuard has already verified. Storage and
 * files come from the same backend-mediated saved-upload endpoints the
 * Upload/Files pages use, so nothing here talks to Cloudflare directly.
 */
export default function Profile() {
  const navigate = useNavigate()
  const user = auth.currentUser
  const googleAccount = isGoogleUser(user)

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

  const [currentName, setCurrentName] = useState(user?.displayName ?? '')
  const [nameInput, setNameInput] = useState(user?.displayName ?? '')
  const [savingName, setSavingName] = useState(false)
  const [nameError, setNameError] = useState('')
  const [nameSaved, setNameSaved] = useState('')

  const [resetSending, setResetSending] = useState(false)
  const [resetError, setResetError] = useState('')
  const [resetMessage, setResetMessage] = useState('')

  const [signingOut, setSigningOut] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [storageChecked, setStorageChecked] = useState(false)

  useEffect(() => {
    let active = true
    Promise.resolve(fetchSavedUploads()).finally(() => {
      if (active) setStorageChecked(true)
    })
    return () => {
      active = false
    }
  }, [fetchSavedUploads])

  const normalizedInput = nameInput.trim().replace(/\s+/g, ' ')
  const nameUnchanged = normalizedInput === currentName

  const handleSaveName = async (event) => {
    event.preventDefault()
    if (nameUnchanged || savingName) return
    setNameError('')
    setNameSaved('')
    setSavingName(true)
    try {
      const cleaned = await updateUserDisplayName(normalizedInput)
      setCurrentName(cleaned)
      setNameInput(cleaned)
      setNameSaved(
        cleaned
          ? 'Display name saved. It now shows in the header and account menu.'
          : 'Display name cleared — your email is shown instead.',
      )
    } catch (err) {
      const info = friendlyAuthError(err)
      setNameError(info?.message || 'Could not update your display name. Check your connection and try again.')
    } finally {
      setSavingName(false)
    }
  }

  const handleSendReset = async () => {
    if (!user?.email || resetSending) return
    setResetError('')
    setResetMessage('')
    setResetSending(true)
    try {
      await requestPasswordResetEmail(user.email)
      setResetMessage(`Password reset link sent to ${user.email}. Check your inbox and spam folder.`)
    } catch (err) {
      const info = friendlyAuthError(err)
      setResetError(info?.message || 'Could not send the reset email. Please try again.')
    } finally {
      setResetSending(false)
    }
  }

  const handleSignOut = async () => {
    setSigningOut(true)
    try {
      await signOut()
      navigate('/login')
    } finally {
      setSigningOut(false)
    }
  }

  const providerLabel = accountProviderLabel(user)
  const verificationLabel = accountVerificationLabel(user)
  const email = user?.email ?? ''
  const createdLabel = formatAccountDate(user?.metadata?.creationTime)
  const lastSignInLabel = formatAccountDate(user?.metadata?.lastSignInTime)
  const badgeStyle = {
    background: 'var(--bg-input)',
    border: '1px solid var(--border-subtle)',
    color: 'var(--text-secondary)',
  }

  return (
    <section className="mx-auto w-full" style={{ maxWidth: 980 }} aria-labelledby="profile-title">
      <Helmet>
        <title>Profile &amp; Account — SENOVA Digital Lab</title>
        <meta
          name="description"
          content="Manage your SENOVA profile, sign-in security, storage quota and saved sales files."
        />
      </Helmet>

      <motion.div
        className="flex flex-wrap items-end justify-between gap-3"
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: EASE }}
      >
        <div className="min-w-0">
          <h1 id="profile-title" className="text-display text-xl">
            Profile &amp; account
          </h1>
          <p className="text-xs mt-1 max-w-xl" style={{ color: 'var(--text-secondary)' }}>
            Your sign-in details, storage quota and saved scans — all in one place.
          </p>
        </div>
        <button
          type="button"
          className="btn shrink-0"
          onClick={handleSignOut}
          disabled={signingOut}
          aria-busy={signingOut}
        >
          <Icon name="logout" className="w-3.5 h-3.5" />
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </motion.div>

      <div className="mt-4 grid grid-cols-1 lg:grid-cols-3 gap-[var(--gap)] items-start">
        <motion.div
          className="lg:col-span-2 space-y-[var(--gap)]"
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35, delay: 0.05, ease: EASE }}
        >
          {/* ── Identity ─────────────────────────────────────────────── */}
          <section className="card card-pad">
            <div className="flex items-start gap-3.5">
              <UserAvatar user={user} size={56} style={{ boxShadow: 'none' }} />
              <div className="min-w-0 flex-1">
                <h2 className="text-display text-lg truncate">{currentName || 'Signed in'}</h2>
                <p className="text-xs break-words" style={{ color: 'var(--text-secondary)' }}>
                  {displayIdentifier(user)}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
                    style={badgeStyle}
                  >
                    <Icon name={googleAccount ? 'shield' : 'mail'} className="w-3 h-3" />
                    {providerLabel}
                  </span>
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
                    style={badgeStyle}
                  >
                    <Icon name="check" className="w-3 h-3" />
                    {verificationLabel}
                  </span>
                </div>
              </div>
            </div>

            <form
              onSubmit={handleSaveName}
              className="mt-4 pt-4"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              <label
                htmlFor="profile-display-name"
                className="block text-[12px] font-semibold mb-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                Display name
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  id="profile-display-name"
                  type="text"
                  className="field-input flex-1 min-w-0"
                  value={nameInput}
                  onChange={(event) => {
                    setNameInput(event.target.value)
                    setNameSaved('')
                    setNameError('')
                  }}
                  maxLength={60}
                  autoComplete="name"
                  placeholder="e.g. Naveen"
                />
                <button
                  type="submit"
                  className="btn-primary shrink-0"
                  disabled={savingName || nameUnchanged}
                  aria-busy={savingName}
                >
                  {savingName ? <Spinner label="Saving…" /> : 'Save name'}
                </button>
              </div>
              <p className="text-[11.5px] mt-1.5" style={{ color: 'var(--text-muted)' }}>
                Shown in the header and account menu. Leave blank to fall back to your email.
              </p>
              {nameSaved && (
                <p role="status" className="note mt-3" data-tone="success">
                  <Icon name="check" className="w-4 h-4 shrink-0 mt-px" />
                  <span>{nameSaved}</span>
                </p>
              )}
              {nameError && (
                <p role="alert" className="note mt-3" data-tone="danger">
                  <Icon name="alert" className="w-4 h-4 shrink-0 mt-px" />
                  <span>{nameError}</span>
                </p>
              )}
            </form>

            <dl
              className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3 mt-4 pt-4"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              <div className="min-w-0">
                <dt className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  Email address
                </dt>
                <dd className="text-xs font-medium mt-0.5 break-words">{email || 'Not provided'}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  Sign-in method
                </dt>
                <dd className="text-xs font-medium mt-0.5">{providerLabel}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  Account created
                </dt>
                <dd className="text-xs font-medium mt-0.5">{createdLabel || '—'}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  Last sign-in
                </dt>
                <dd className="text-xs font-medium mt-0.5">{lastSignInLabel || '—'}</dd>
              </div>
            </dl>
          </section>

          {/* ── Sign-in & security ───────────────────────────────────── */}
          <section className="card card-pad">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold">Sign-in &amp; security</h2>
                <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  Password recovery and account removal.
                </p>
              </div>
              <span
                className="shrink-0 w-8 h-8 rounded-lg flex items-center justify-center"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
                aria-hidden="true"
              >
                <Icon name="shield" className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
              </span>
            </div>

            <div className="mt-3 pt-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
              {googleAccount ? (
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  You sign in with Google. Manage your password and 2-Step Verification from your Google
                  Account — SENOVA never stores your Google password.
                </p>
              ) : (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-xs font-medium">Password</p>
                      <p className="text-[11.5px] mt-0.5 break-words" style={{ color: 'var(--text-muted)' }}>
                        Send a password reset link to {email || 'your email address'}.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn shrink-0 self-start sm:self-auto"
                      onClick={handleSendReset}
                      disabled={resetSending || !email}
                      aria-busy={resetSending}
                    >
                      {resetSending ? <Spinner label="Sending…" /> : 'Send reset email'}
                    </button>
                  </div>
                  {resetMessage && (
                    <p role="status" className="note mt-3" data-tone="success">
                      <Icon name="check" className="w-4 h-4 shrink-0 mt-px" />
                      <span>{resetMessage}</span>
                    </p>
                  )}
                  {resetError && (
                    <p role="alert" className="note mt-3" data-tone="danger">
                      <Icon name="alert" className="w-4 h-4 shrink-0 mt-px" />
                      <span>{resetError}</span>
                    </p>
                  )}
                </>
              )}
            </div>

            <div
              className="mt-3 pt-3 flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              <div className="min-w-0">
                <p className="text-xs font-medium">Delete account</p>
                <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  Permanently removes your sign-in, saved files and remembered mappings. This cannot be
                  undone.
                </p>
              </div>
              <button
                type="button"
                className="btn shrink-0 self-start sm:self-auto"
                style={{
                  color: 'var(--accent-red)',
                  borderColor: 'color-mix(in srgb, var(--accent-red) 35%, transparent)',
                }}
                onClick={() => setDeleteDialogOpen(true)}
              >
                <Icon name="trash" className="w-3.5 h-3.5" />
                Delete account
              </button>
            </div>
          </section>
        </motion.div>

        {/* ── Storage summary ────────────────────────────────────────── */}
        <motion.section
          className="card card-pad"
          aria-labelledby="profile-storage-title"
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35, delay: 0.1, ease: EASE }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id="profile-storage-title" className="text-[13px] font-semibold">
                Storage
              </h2>
              <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                Saved files stay in your account until you delete them.
              </p>
            </div>
            <span
              className="shrink-0 w-8 h-8 rounded-lg flex items-center justify-center"
              style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)' }}
              aria-hidden="true"
            >
              <Icon name="folder" className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
            </span>
          </div>

          <div className="mt-3">
            {storageChecked && !savedUploadsLoading && !cloudStorageEnabled && !savedUploadsError ? (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Cloud storage is not enabled on this server. Files you upload stay available for
                the current session only.
              </p>
            ) : storageUsage ? (
              <StorageMeter usage={storageUsage} />
            ) : savedUploadsLoading || !storageChecked ? (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Checking storage…
              </p>
            ) : (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Storage details are unavailable right now. Open saved files to retry.
              </p>
            )}
          </div>

          <div className="mt-4 flex flex-col gap-2">
            <Link to="/files" className="btn w-full">
              <Icon name="folder" className="w-3.5 h-3.5" />
              Open saved files
            </Link>
            <Link to="/upload" className="btn-primary w-full">
              <Icon name="upload" className="w-3.5 h-3.5" />
              Upload a new file
            </Link>
          </div>
        </motion.section>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, delay: 0.14, ease: EASE }}
      >
        <SavedUploadsPanel
          className="mt-[var(--gap)]"
          uploads={savedUploads}
          usage={storageUsage}
          loading={savedUploadsLoading}
          error={savedUploadsError}
          cloudEnabled={cloudStorageEnabled}
          title="Recent saved files"
          subtitle="Open, download or delete your latest saved scans — private to your account."
          limit={4}
          viewAllTo="/files"
          showStorage={false}
          onOpen={(fileId) => navigate(`/dashboard?fileId=${encodeURIComponent(fileId)}`)}
          onDownload={downloadSavedUpload}
          onDelete={deleteSavedUpload}
          onRetry={fetchSavedUploads}
        />
      </motion.div>

      <DeleteAccountDialog
        open={deleteDialogOpen}
        onClose={() => setDeleteDialogOpen(false)}
        isGoogleAccount={googleAccount}
        accountEmail={email}
      />
    </section>
  )
}
