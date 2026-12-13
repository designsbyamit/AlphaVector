// lib/usage.ts
// Measures what each Blueprint costs and keeps one person from spending the whole AI budget.
//
// - Every orchestrate and Blueprint request stores its per-call token counts as an AuditEvent
//   ("ops.token_usage"), so /api/health can show average tokens and estimated cost per Blueprint.
// - New analyses are limited per person per day (BLUEPRINT_DAILY_LIMIT, default 5; signed-in 10),
//   counted by a salted hash of the IP address or by user id. No raw IP is stored.
import crypto from 'crypto'
import type { CallUsage } from '@/lib/router'

// USD per million tokens. gemini-3.8-flash paid tier (Google AI Studio pricing page, read 13 Dec 2026):
// $0.75 in / $3.75 out until 31 Dec 2026, then $1.50 / $7.50. Thinking tokens bill as output.
// Other models use the same rates, so the estimate errs high. Override with GEMINI_PRICES='{"in":1.5,"out":7.5}'.
function prices(now = new Date()): { in: number; out: number } {
  try { const p = JSON.parse(process.env.GEMINI_PRICES ?? ''); if (p?.in && p?.out) return p } catch { /* default */ }
  return now < new Date('2027-01-01T00:00:00Z') ? { in: 0.75, out: 3.75 } : { in: 1.5, out: 7.5 }
}

const getDb = async () => (await import('@/lib/db')).db

export interface UsageTotals { calls: number; input: number; output: number; thoughts: number; estUsd: number }

export function totals(usage: CallUsage[], now = new Date()): UsageTotals {
  const p = prices(now)
  const t = usage.reduce((a, u) => ({ calls: a.calls + 1, input: a.input + u.input, output: a.output + u.output, thoughts: a.thoughts + u.thoughts }), { calls: 0, input: 0, output: 0, thoughts: 0 })
  return { ...t, estUsd: Math.round(((t.input * p.in + (t.output + t.thoughts) * p.out) / 1e6) * 10000) / 10000 }
}

export function requesterKey(headers: Headers, userId?: string | null): string {
  if (userId) return `user:${userId}`
  const ip = (headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || headers.get('x-real-ip') || 'unknown'
  return 'ip:' + crypto.createHash('sha256').update(`${process.env.JWT_SECRET ?? 'alphavector'}|${ip}`).digest('hex').slice(0, 24)
}

/** Store the token usage of one request. Never throws. */
export async function recordUsage(route: string, usage: CallUsage[], key: string, userId?: string | null): Promise<UsageTotals> {
  const t = totals(usage)
  console.log(`[usage] ${route}: ${t.calls} calls, ${t.input} in, ${t.output} out, ${t.thoughts} thinking, ~$${t.estUsd}`)
  const db = await getDb().catch(() => null)
  await db?.auditEvent.create({
    data: { action: 'ops.token_usage', entityType: 'requester', entityId: key, userId: userId ?? null, metadata: { route, totals: { ...t }, calls: usage.map((u) => ({ ...u })) } },
  }).catch(() => undefined)
  return t
}

const limitFor = (signedIn: boolean) => {
  const n = Number(signedIn ? process.env.BLUEPRINT_DAILY_LIMIT_SIGNED_IN ?? 10 : process.env.BLUEPRINT_DAILY_LIMIT ?? 5)
  return Number.isFinite(n) && n > 0 ? n : Infinity
}

/** Counts a new analysis and says whether this person is still under today's limit. Fails open. */
export async function takeDailyRun(key: string, signedIn: boolean): Promise<{ ok: boolean; limit: number; used: number }> {
  const limit = limitFor(signedIn)
  try {
    const db = await getDb()
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const used = await db.auditEvent.count({ where: { action: 'usage.blueprint_run', entityId: key, createdAt: { gte: since } } })
    if (used >= limit) return { ok: false, limit, used }
    await db.auditEvent.create({ data: { action: 'usage.blueprint_run', entityType: 'requester', entityId: key } })
    return { ok: true, limit, used: used + 1 }
  } catch {
    return { ok: true, limit, used: 0 }
  }
}

/** Average tokens and estimated cost per Blueprint over the last 7 days, for /api/health. */
export async function usageSummary(): Promise<{ runs: number; avgTokensIn: number; avgTokensOut: number; avgEstUsd: number }> {
  const db = await getDb()
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const [rows, runs] = await Promise.all([
    db.auditEvent.findMany({ where: { action: 'ops.token_usage', createdAt: { gte: since } }, select: { metadata: true }, take: 2000 }),
    db.auditEvent.count({ where: { action: 'usage.blueprint_run', createdAt: { gte: since } } }),
  ])
  const sum = rows.reduce((a, r) => {
    const t = (r.metadata as { totals?: UsageTotals } | null)?.totals
    return t ? { in: a.in + t.input, out: a.out + t.output + t.thoughts, usd: a.usd + t.estUsd } : a
  }, { in: 0, out: 0, usd: 0 })
  const n = Math.max(1, runs)
  return { runs, avgTokensIn: Math.round(sum.in / n), avgTokensOut: Math.round(sum.out / n), avgEstUsd: Math.round((sum.usd / n) * 10000) / 10000 }
}
