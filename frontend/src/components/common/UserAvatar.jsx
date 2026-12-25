import { useEffect, useState } from 'react'

import { displayIdentifier } from '../../utils/authValidation'

/**
 * Account avatar: uses the Google profile photo when one exists and falls
 * back to the account's initial on the accent background. Shared by the
 * header menu trigger, menu header and Profile page so they never drift.
 */
export default function UserAvatar({ user, size = 32, className = '', style }) {
  const photoURL = user?.photoURL || ''
  const [imageFailed, setImageFailed] = useState(false)

  useEffect(() => {
    setImageFailed(false)
  }, [photoURL])

  const identifier = (user?.displayName || displayIdentifier(user) || '?').trim()
  const initials = (identifier.charAt(0) || '?').toUpperCase()
  const showImage = Boolean(photoURL) && !imageFailed

  return (
    <span
      className={`shrink-0 rounded-full overflow-hidden flex items-center justify-center font-bold ${className}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(11, Math.round(size * 0.38)),
        background: 'var(--gradient-accent)',
        color: '#ffffff',
        boxShadow: 'var(--shadow-glow)',
        ...style,
      }}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          src={photoURL}
          alt=""
          width={size}
          height={size}
          className="w-full h-full object-cover"
          onError={() => setImageFailed(true)}
        />
      ) : (
        initials
      )}
    </span>
  )
}
