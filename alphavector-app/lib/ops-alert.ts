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

/** Record a lighter run and, if none went out in the last hour, message the owner. Never throws. */
export async function alertLiteAnalysis(info: { route: string; reasons: string[]; userId?: string | null }): Promise<void> {
  console.warn(`[ops] lighter analysis on ${info.route}: ${info.reasons.join('; ')}`)
  await withTimeout(send(info).catch((e) => console.error('[ops] alert failed:', e)), 5000)
}

async function send(info: { route: string; reasons: string[]; userId?: string | null }) {
  const metadata = { route: info.route, reasons: info.reasons }
  await db.auditEvent.create({ data: { action: 'ops.lite_analysis', entityType: 'Analysis', userId: info.userId ?? null, metadata } }).catch(() => undefined)

  const since = new Date(Date.now() - ALERT_EVERY_MS)
  const recent = await db.auditEvent.findFirst({ where: { action: 'ops.alert_sent', createdAt: { gte: since } } }).catch(() => null)
  if (recent) return
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const count = await db.auditEvent.count({ where: { action: 'ops.lite_analysis', createdAt: { gte: day } } }).catch(() => 1)

  const subject = 'AlphaVector: people are getting the lighter analysis'
  const lines = [
    `${count} Blueprint run(s) in the last 24 hours used the lighter analysis instead of the full Gemini pipeline.`,
    `Latest: ${info.route}. ${info.reasons.join('; ')}.`,
    'Most likely cause: the Gemini key is on the free tier (slow or rate-limited on long replies).',
    'Fix: enable billing for the Gemini API key in Google AI Studio, or set GEMINI_MODEL to a faster model. Check /api/health for key status.',
  ]
  const sent: string[] = []

  const resendKey = (process.env.RESEND_API_KEY ?? '').trim()
  if (resendKey) {
    const { error } = await new Resend(resendKey).emails.send({
      from: process.env.OPS_ALERT_FROM ?? 'AlphaVector <onboarding@resend.dev>',
      to: [process.env.OPS_ALERT_EMAIL ?? OWNER_EMAIL],
      subject,
      text: lines.join('\n\n'),
    })
    if (error) console.error('[ops] alert email failed:', error.message)
    else sent.push('email')
  }

  const hook = (process.env.OPS_ALERT_WEBHOOK_URL ?? '').trim()
  if (hook) {
    const text = `${subject}\n${lines.join('\n')}`
    // "text" is read by Slack and ntfy-style hooks, "content" by Discord.
    const res = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, content: text }) }).catch(() => null)
    if (res?.ok) sent.push('webhook')
    else console.error('[ops] alert webhook failed:', res?.status ?? 'network error')
  }

  if (!sent.length) console.error('[ops] no alert channel is configured: set RESEND_API_KEY or OPS_ALERT_WEBHOOK_URL')
  await db.auditEvent.create({ data: { action: 'ops.alert_sent', entityType: 'Analysis', metadata: { channels: sent, count } } }).catch(() => undefined)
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
