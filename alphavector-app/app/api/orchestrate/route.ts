// app/api/orchestrate/route.ts
// Runs the four v0.2 agents and the Orchestrator, streaming progress as server-sent events.
// If the agent pass fails for any reason, it falls back to the single-call Career Alpha so the
// person is never blocked: they just get the report without the Deep analysis detail.
import { NextRequest } from 'next/server'
import { runAgents, orchestratorAgent, toCareerAlpha, buildDeepAnalysis, betsFrom } from '@/lib/orchestrator'
import { computeCareerAlpha } from '@/lib/career-alpha'
import { growthAgent, fallbackGrowth } from '@/lib/growth-agent'
import { saveWorkingRun } from '@/lib/analysis-store'
import { getSession } from '@/lib/auth'
import { friendlyProviderError, isBillingError, withProviderTrace } from '@/lib/router'
import { qualityOf, alertLiteAnalysis, alertAiDown } from '@/lib/ops-alert'
import { requesterKey, takeDailyRun, recordUsage } from '@/lib/usage'
import { normalizeExtracted } from '@/lib/extracted-shape'
import type { ExtractedCareerData } from '@/types/wingspan'

export const maxDuration = 300

// The agent team gets this long. After it, the single-call analysis still has time to finish
// inside maxDuration, so the person always gets a result instead of a killed function.
const AGENT_DEADLINE_MS = 175_000
const deadline = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Agent team did not finish within ${Math.round(ms / 1000)}s (timed out)`)), ms))])

const LABELS = {
  aggregator: 'Reading your evidence…',
  careerDna: 'Building your Career DNA…',
  market: 'Scanning the market…',
  directions: 'Scoring career directions…',
  orchestrator: 'Weighing everything together…',
  growth: 'Planning how you close the gaps…',
} as const

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({})) as { extractedData?: ExtractedCareerData; interests?: string[] }
  if (!body.extractedData) {
    return new Response(JSON.stringify({ error: 'extractedData is required' }), { status: 400, headers: { 'Content-Type': 'application/json' } })
  }
  const data = normalizeExtracted(body.extractedData)
  const interests = Array.isArray(body.interests) ? body.interests : []
  const session = await getSession().catch(() => null)
  const requester = requesterKey(req.headers, session?.userId)
  const gate = await takeDailyRun(requester, !!session)
  if (!gate.ok) {
    return new Response(JSON.stringify({ error: `You have built ${gate.used} Blueprints in the last 24 hours, the daily limit${session ? '' : ' without an account'}. Please come back tomorrow${session ? '' : ', or create a free account for a higher limit'}.` }), { status: 429, headers: { 'Content-Type': 'application/json' } })
  }
  const encoder = new TextEncoder()

  const stream = new ReadableStream({
    async start(controller) {
      const send = (type: string, payload: object = {}) =>
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`))
      try {
        const startedAt = Date.now()
        const { value: result, providers, usage } = await withProviderTrace(async () => {
        try {
          const agentsDone = deadline((async () => {
          const run = await runAgents(data, interests, (id, status, note) => {
            send('agent', { id, status, label: LABELS[id], note })
          })
          // The Orchestrator and the Growth Planner both work from the agents' outputs, so they run together.
          const bets = betsFrom(run.careerMap, run.marketGraph)
          send('agent', { id: 'orchestrator', status: 'start', label: LABELS.orchestrator })
          send('agent', { id: 'growth', status: 'start', label: LABELS.growth })
          const t0 = Date.now()
          const [outR, growthR] = await Promise.allSettled([
            orchestratorAgent(run, data, interests).then((o) => { send('agent', { id: 'orchestrator', status: 'done', label: LABELS.orchestrator, note: 'Weighed the agents and formed the recommendation' }); return { o, ms: Date.now() - t0 } }),
            growthAgent(run, bets, data, interests).then((g) => { send('agent', { id: 'growth', status: 'done', label: LABELS.growth, note: `${g.gaps.length} capability gaps and ${g.resources.length} resources across your three directions` }); return { g, ms: Date.now() - t0 } }),
          ])
          if (outR.status === 'rejected') throw outR.reason
          const out = outR.value.o
          const growth = growthR.status === 'fulfilled'
            ? { plan: growthR.value.g, ms: growthR.value.ms }
            : (console.error('Growth Planner failed, using catalog fallback:', growthR.reason), send('agent', { id: 'growth', status: 'error', label: LABELS.growth, note: 'Fell back to topic-matched resources' }), { plan: fallbackGrowth(bets), ms: null })

          return { run, bets, out, outMs: outR.value.ms, growth }
          })(), AGENT_DEADLINE_MS)
          const { run, bets, out, outMs, growth } = await agentsDone
          const careerAlpha = toCareerAlpha(out, run, data, interests)
          const deepAnalysis = buildDeepAnalysis(run, out, outMs, growth)

          if (session) {
            // Best effort: a storage problem must never cost the person their result.
            await saveWorkingRun(
              session.userId,
              { evidenceGraph: run.evidenceGraph, careerDNA: run.careerDNA, marketGraph: run.marketGraph, careerMap: run.careerMap },
              { durationMs: Date.now() - startedAt },
            ).catch((e) => console.error('Could not store analysis run:', e))
          }
          return { payload: { careerAlpha, observations: careerAlpha.observations, deepAnalysis, bets, growth: { gaps: growth.plan.gaps, resources: growth.plan.resources } }, fellBack: false }
        } catch (agentErr) {
          console.error('Agent pipeline failed, falling back to single-call Career Alpha:', agentErr)
          send('agent', { id: 'fallback', status: 'start', label: 'Taking a simpler route…' })
          const careerAlpha = await computeCareerAlpha(data, interests)
          return { payload: { careerAlpha, observations: careerAlpha.observations ?? [], deepAnalysis: null, bets: null }, fellBack: true }
        }
        })
        await recordUsage('orchestrate', usage, requester, session?.userId)
        const analysis = qualityOf(providers, result.fellBack ? ['Agent team did not finish; single-call analysis used'] : [])
        if (analysis.tier === 'lite') await alertLiteAnalysis({ route: 'orchestrate', reasons: analysis.reasons, userId: session?.userId })
        send('complete', { ...result.payload, analysis })
      } catch (err) {
        console.error('Orchestrate error:', err)
        if (isBillingError(err)) await alertAiDown({ route: 'orchestrate', error: err instanceof Error ? err.message : String(err), userId: session?.userId })
        send('error', { error: friendlyProviderError(err) })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' },
  })
}
