import { NextRequest, NextResponse } from 'next/server'

// Daily job-board crawl. The market itself is no longer scanned inside the app: a weekly scheduled
// scan outside the app updates lib/market/landscape.json, so no AI tokens are spent here on market data.
// Vercel Cron sends "Authorization: Bearer $CRON_SECRET"; without the secret configured the route refuses to run.
export const maxDuration = 300

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const { LANDSCAPE } = await import('@/lib/market/landscape')
  const summary = { market: 'static landscape', scannedAt: LANDSCAPE.scannedAt, nextScanDue: LANDSCAPE.nextScanDue }
  let jobs: unknown = null
  try {
    const { crawlJobs } = await import('@/lib/jobs/crawl')
    jobs = await crawlJobs({ budgetMs: 100_000, limit: 10 })
  } catch (e) {
    jobs = { error: e instanceof Error ? e.message.slice(0, 200) : 'failed' }
  }
  return NextResponse.json({ ...summary, jobs })
}
