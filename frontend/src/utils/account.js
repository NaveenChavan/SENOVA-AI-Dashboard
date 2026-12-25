/**
 * Small identity helpers shared by the Profile page (and tests) so provider
 * and verification labels stay consistent instead of being re-derived in JSX.
 */

const PROVIDER_LABELS = {
  'google.com': 'Google',
  password: 'Email & password',
  phone: 'Phone',
}

/** True when the signed-in Firebase user has a linked Google identity. */
export function isGoogleUser(user) {
  return (user?.providerData ?? []).some((p) => p.providerId === 'google.com')
}

/** Human label for how the account signs in (Google, Email & password…). */
export function accountProviderLabel(user) {
  const ids = (user?.providerData ?? []).map((p) => p.providerId)
  const id = ids.includes('google.com') ? 'google.com' : ids[0]
  return PROVIDER_LABELS[id] || 'Email & password'
}

/** Email/identity verification state, phrased for the badge on Profile. */
export function accountVerificationLabel(user) {
  if (!user) return ''
  if (isGoogleUser(user)) return 'Verified with Google'
  return user.emailVerified ? 'Email verified' : 'Verification pending'
}
