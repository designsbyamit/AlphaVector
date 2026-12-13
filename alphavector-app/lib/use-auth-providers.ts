'use client'
import { useEffect, useState } from 'react'

/** True once the server confirms Google sign-in is configured. Hidden until then. */
export function useGoogleSignIn(): boolean {
  const [google, setGoogle] = useState(false)
  useEffect(() => {
    let live = true
    fetch('/api/auth/providers')
      .then((r) => (r.ok ? r.json() : { google: false }))
      .then((d: { google?: boolean }) => { if (live) setGoogle(!!d.google) })
      .catch(() => undefined)
    return () => { live = false }
  }, [])
  return google
}
