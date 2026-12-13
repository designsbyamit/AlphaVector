// app/api/auth/providers/route.ts
// Which sign-in options are configured, so the UI never offers one that cannot work.
import { NextResponse } from 'next/server'

export async function GET() {
  const google = !!(process.env.GOOGLE_CLIENT_ID ?? '').trim() && !!(process.env.GOOGLE_CLIENT_SECRET ?? '').trim()
  return NextResponse.json({ google }, { headers: { 'Cache-Control': 'no-store' } })
}
