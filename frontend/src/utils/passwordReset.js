import api from '../services/api'
import { sendEmailPasswordReset } from '../services/firebase'

/**
 * Request a password-reset email, preferring the backend's branded SendGrid
 * sender (same path as ForgotPassword) and falling back to Firebase's own
 * sender when the backend isn't configured to dispatch yet or is unreachable.
 *
 * Throws only when the fallback also fails, so callers can surface a retry
 * message instead of silently pretending an email went out.
 */
export async function requestPasswordResetEmail(email) {
  let dispatched = false
  try {
    const { data } = await api.post('/auth/forgot-password', { email })
    dispatched = data?.email_dispatched !== false
  } catch {
    dispatched = false
  }
  if (!dispatched) {
    await sendEmailPasswordReset(email)
  }
}
