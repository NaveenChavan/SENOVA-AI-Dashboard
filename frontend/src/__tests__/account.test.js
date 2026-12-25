import { describe, expect, it } from 'vitest'

import {
  accountProviderLabel,
  accountVerificationLabel,
  isGoogleUser,
} from '../utils/account'

describe('account identity helpers', () => {
  it('detects Google sign-in from the provider list', () => {
    expect(isGoogleUser({ providerData: [{ providerId: 'google.com' }] })).toBe(true)
    expect(isGoogleUser({ providerData: [{ providerId: 'password' }] })).toBe(false)
    expect(isGoogleUser(null)).toBe(false)
  })

  it('labels the sign-in method for Google, email/password and phone accounts', () => {
    expect(accountProviderLabel({ providerData: [{ providerId: 'google.com' }] })).toBe('Google')
    expect(accountProviderLabel({ providerData: [{ providerId: 'password' }] })).toBe('Email & password')
    expect(accountProviderLabel({ providerData: [{ providerId: 'phone' }] })).toBe('Phone')
    expect(accountProviderLabel({})).toBe('Email & password')
  })

  it('describes verification state for Google and email accounts', () => {
    expect(accountVerificationLabel({ providerData: [{ providerId: 'google.com' }], emailVerified: false })).toBe(
      'Verified with Google',
    )
    expect(accountVerificationLabel({ providerData: [{ providerId: 'password' }], emailVerified: true })).toBe(
      'Email verified',
    )
    expect(accountVerificationLabel({ providerData: [{ providerId: 'password' }], emailVerified: false })).toBe(
      'Verification pending',
    )
    expect(accountVerificationLabel(null)).toBe('')
  })
})
