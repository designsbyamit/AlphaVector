// lib/ops-alert.ts
// Tells the owner when people are getting the lighter analysis, so the AI plan can be upgraded.
//
// Every lighter run is recorded as an AuditEvent ("ops.lite_analysis"). At most once an hour the
// owner also gets a message: by email when RESEND_API_KEY is set (to OPS_ALERT_EMAIL), and/or as a
// POST to OPS_ALERT_WEBHOOK_URL (Slack, Discord, ntfy or any webhook). /api/health shows the count.
import { Resend } from 'resend'
import { db } from '@/lib/db'

const OWNER_EMAIL = 'uxbyamit@gmail.com'
const ALERT_EVERY_MS = 60 * 60 * 1000

export { qualityOf, mergeQuality, type AnalysisQuality, type AnalysisTier } from '@/lib/analysis-quality'

const withTimeout = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))])

/** The AI provider refused every call (out of credits, billing off). Message the owner, at most hourly. Never throws. */
export async function alertAiDown(info: { route: string; error: string; userId?: string | null }): Promise<void> {
  console.error(`[ops] AI unavailable on ${info.route}: ${info.error.slice(0, 200)}`)
  await withTimeout(notify('ops.ai_down', info.userId ?? null, { route: info.route, error: info.error.slice(0, 300) },
    'AlphaVector: Blueprints are failing (AI credits or billing)',
    (count) => [
      `${count} Blueprint request(s) in the last 24 hours failed because the AI provider refused them.`,
      `Latest error on ${info.route}: ${info.error.slice(0, 300)}`,
      'Most likely cause: the Gemini API key has run out of prepaid credits or billing is off. Top up in Google AI Studio (Projects, Billing) and the app recovers on its own.',
    ]).catch((e) => console.error('[ops] alert failed:', e)), 5000)
}

/** Record a lighter run and, if none went out in the last hour, message the owner. Never throws. */
export async function alertLiteAnalysis(info: { route: string; reasons: string[]; userId?: string | null }): Promise<void> {
  console.warn(`[ops] lighter analysis on ${info.route}: ${info.reasons.join('; ')}`)
  await withTimeout(send(info).catch((e) => console.error('[ops] alert failed:', e)), 5000)
}

async function send(info: { route: string; reasons: string[]; userId?: string | null }) {
  await notify('ops.lite_analysis', info.userId ?? null, { route: info.route, reasons: info.reasons },
    'AlphaVector: people are getting the lighter analysis',
    (count) => [
      `${count} Blueprint run(s) in the last 24 hours used the lighter analysis instead of the full Gemini pipeline.`,
      `Latest: ${info.route}. ${info.reasons.join('; ')}.`,
      'Most likely cause: the Gemini key is on the free tier or low on credits (slow or rate-limited on long replies).',
      'Fix: top up or enable billing for the Gemini API key in Google AI Studio. Check /api/health for key status.',
    ])
}

/** Record the event; at most once an hour per kind, message the owner by email and/or webhook. */
async function notify(action: string, userId: string | null, metadata: Record<string, unknown>, subject: string, lines: (count: number) => string[]) {
  await db.auditEvent.create({ data: { action, entityType: 'Analysis', userId, metadata: metadata as never } }).catch(() => undefined)

  const since = new Date(Date.now() - ALERT_EVERY_MS)
  const recent = await db.auditEvent.findFirst({ where: { action: 'ops.alert_sent', entityId: action, createdAt: { gte: since } } }).catch(() => null)
  if (recent) return
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const count = await db.auditEvent.count({ where: { action, createdAt: { gte: day } } }).catch(() => 1)
  const body = lines(count)
  const sent: string[] = []

  const resendKey = (process.env.RESEND_API_KEY ?? '').trim()
  if (resendKey) {
    const { error } = await new Resend(resendKey).emails.send({
      from: process.env.OPS_ALERT_FROM ?? 'AlphaVector <onboarding@resend.dev>',
      to: [process.env.OPS_ALERT_EMAIL ?? OWNER_EMAIL],
      subject,
      text: body.join('\n\n'),
    })
    if (error) console.error('[ops] alert email failed:', error.message)
    else sent.push('email')
  }

  const hook = (process.env.OPS_ALERT_WEBHOOK_URL ?? '').trim()
  if (hook) {
    const text = `${subject}\n${body.join('\n')}`
    // "text" is read by Slack and ntfy-style hooks, "content" by Discord.
    const res = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, content: text }) }).catch(() => null)
    if (res?.ok) sent.push('webhook')
    else console.error('[ops] alert webhook failed:', res?.status ?? 'network error')
  }

  if (!sent.length) console.error('[ops] no alert channel is configured: set RESEND_API_KEY or OPS_ALERT_WEBHOOK_URL')
  await db.auditEvent.create({ data: { action: 'ops.alert_sent', entityType: 'Analysis', entityId: action, metadata: { channels: sent, count } } }).catch(() => undefined)
}

/** Summary for /api/health. */
export async function liteAnalysisStatus(): Promise<{ last24h: number; lastAt: string | null; lastAlertAt: string | null }> {
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const [last24h, last, alert] = await Promise.all([
    db.auditEvent.count({ where: { action: 'ops.lite_analysis', createdAt: { gte: day } } }),
    db.auditEvent.findFirst({ where: { action: 'ops.lite_analysis' }, orderBy: { createdAt: 'desc' } }),
    db.auditEvent.findFirst({ where: { action: 'ops.alert_sent' }, orderBy: { createdAt: 'desc' } }),
  ])
  return { last24h, lastAt: last?.createdAt.toISOString() ?? null, lastAlertAt: alert?.createdAt.toISOString() ?? null }
}
