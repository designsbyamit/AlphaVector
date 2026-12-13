// lib/market/landscape.ts
// The design job market, researched outside the app and stored in landscape.json. The app never
// scans the market itself: a weekly scheduled scan updates the JSON, and every Blueprint reads it.
// This replaces the per-person Market Intelligence agent (one of the longest AI calls) at zero token cost.
import { z } from 'zod'
import raw from './landscape.json'
import type { MarketGraph } from '@/types/career-intelligence'
import type { MarketBriefing, BriefingItem } from './context'

const pct = z.number().min(0).max(100)
const BANDS = ['student', 'early', 'mid', 'senior', 'leader'] as const
export type Band = (typeof BANDS)[number]
const ORG_TYPES = ['product', 'gcc', 'it_services', 'consulting', 'agency', 'startup', 'bfsi', 'healthcare', 'government', 'ecommerce', 'edtech', 'manufacturing'] as const
export type OrgType = (typeof ORG_TYPES)[number]

const sourceSchema = z.object({
  id: z.string().min(1), publisher: z.string().min(1), title: z.string().min(1), url: z.string().url(),
  published: z.string().min(4), type: z.enum(['government', 'labour_market', 'employer', 'research', 'industry', 'investment', 'expert', 'weak_signal']),
  region: z.string().min(1), reliability: z.number().min(0).max(1),
})
const evidenceSchema = z.object({
  sourceId: z.string(), signal: z.string().min(10),
  directionality: z.enum(['positive', 'negative', 'uncertain']),
  horizon: z.enum(['current', '1-3_years', '3-5_years', '5-10_years']), magnitude: z.number().min(0).max(1),
})
const directionSchema = z.object({
  id: z.string(), name: z.string().min(3), keywords: z.array(z.string()).min(1),
  currentDemand: pct, momentum: pct, futurePotential: pct, resilience: pct,
  adjacency: z.array(z.string()), currentCapabilities: z.array(z.string()), growingCapabilities: z.array(z.string()), decliningCapabilities: z.array(z.string()),
  futureThesis: z.string().min(20), invalidationRisks: z.array(z.string()).min(2),
  horizon: z.string(), confidence: z.number().min(0).max(1),
  bands: z.object(Object.fromEntries(BANDS.map((b) => [b, pct])) as Record<Band, typeof pct>),
  orgTypes: z.object(Object.fromEntries(ORG_TYPES.map((o) => [o, pct])) as Record<OrgType, typeof pct>),
  salaryIndia: z.record(z.string(), z.unknown()).optional(),
  evidence: z.array(evidenceSchema).min(1),
})
export const landscapeSchema = z.object({
  version: z.string(), scannedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), nextScanDue: z.string(), scanCadence: z.string(), method: z.string(),
  regions: z.array(z.string()), bands: z.record(z.string(), z.string()),
  sources: z.array(sourceSchema).min(10),
  orgTypes: z.array(z.object({
    id: z.enum(ORG_TYPES), label: z.string(), outlook: z.enum(['growing', 'stable', 'shrinking']), designHiring: z.string(), juniorFriendly: pct,
    signals: z.array(z.object({ sourceId: z.string(), statement: z.string(), directionality: z.enum(['positive', 'negative', 'uncertain']) })),
  })).length(ORG_TYPES.length),
  directions: z.array(directionSchema).min(10),
  capabilityRequirements: z.array(z.object({ capability: z.string(), importance: pct, levelRequired: pct, futureImportance: pct, marketDemand: pct })).min(10),
  signals: z.array(z.object({ sourceId: z.string(), statement: z.string().min(10), region: z.string(), observedAt: z.string(), topics: z.array(z.string()) })).min(10),
}).superRefine((l, ctx) => {
  const ids = new Set(l.sources.map((s) => s.id))
  const check = (id: string, where: string) => { if (!ids.has(id)) ctx.addIssue({ code: 'custom', message: `${where} cites unknown source "${id}"` }) }
  l.directions.forEach((d) => d.evidence.forEach((e) => check(e.sourceId, d.id)))
  l.orgTypes.forEach((o) => o.signals.forEach((s) => check(s.sourceId, o.id)))
  l.signals.forEach((s, i) => check(s.sourceId, `signal ${i}`))
})
export type Landscape = z.infer<typeof landscapeSchema>

export const LANDSCAPE: Landscape = raw as Landscape

const sourceById = new Map(LANDSCAPE.sources.map((s) => [s.id, s]))
const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)))

/** How strongly a direction matches the person's field words (roles, project names, interests). */
function relevance(d: Landscape['directions'][number], fields: string[]): number {
  const text = ` ${fields.join(' ').toLowerCase()} `
  return d.keywords.reduce((n, k) => n + (text.includes(k.toLowerCase()) ? 1 : 0), 0)
}

/**
 * The MarketGraph for one person, built from the stored landscape with no AI call. Demand is
 * adjusted to the person's experience band, and the directions most relevant to their field come first.
 */
export function landscapeGraph(fields: string[] = [], band: Band | null = null, regions: string[] = []): MarketGraph {
  const india = regions.length === 0 || regions.some((r) => /india/i.test(r))
  const ranked = LANDSCAPE.directions
    .map((d) => ({ d, rel: relevance(d, fields), fit: band ? d.bands[band] : d.currentDemand }))
    .sort((a, b) => (b.rel - a.rel) || (b.fit - a.fit))
    .slice(0, 14)
  return {
    version: '0.2',
    directions: ranked.map(({ d }) => ({
      name: d.name,
      currentDemand: band ? clamp(0.5 * d.currentDemand + 0.5 * d.bands[band]) : d.currentDemand,
      momentum: d.momentum, futurePotential: d.futurePotential, resilience: d.resilience,
      adjacency: d.adjacency, currentCapabilities: d.currentCapabilities, growingCapabilities: d.growingCapabilities, decliningCapabilities: d.decliningCapabilities,
      futureThesis: d.futureThesis, invalidationRisks: d.invalidationRisks,
      geography: india ? ['India', 'Global'] : ['Global'], horizon: d.horizon, confidence: d.confidence,
      evidence: d.evidence.slice(0, 3).map((e, i) => {
        const s = sourceById.get(e.sourceId)
        return {
          id: `${d.id}-e${i + 1}`, direction: d.name, signal: e.signal, source: s ? `${s.publisher}: ${s.title}` : e.sourceId,
          sourceType: s?.type ?? 'weak_signal', geography: s?.region ?? 'Global', observedAt: s?.published ?? '',
          horizon: e.horizon, directionality: e.directionality, magnitude: e.magnitude, reliability: s?.reliability ?? 0.5, supportingEvidence: s ? [s.url] : [],
        }
      }),
    })) as MarketGraph['directions'],
    capabilityRequirements: LANDSCAPE.capabilityRequirements,
    confidence: 0.7,
  }
}

const ENTRY = /entry|fresher|junior|student/i

/** A short, cited briefing from the stored landscape (same shape the market database used to give). */
export function landscapeBriefing(regions: string[] = [], limit = 36, opts: { entryLevel?: boolean; cite?: boolean } = {}): MarketBriefing {
  const want = new Set(['Global', ...regions.map((r) => (/india/i.test(r) ? 'India' : r))])
  const scored = LANDSCAPE.signals.map((s, i) => {
    const src = sourceById.get(s.sourceId)
    const score = (src?.reliability ?? 0.5) + (want.has(s.region) ? 0.25 : 0) + (opts.entryLevel && s.topics.some((t) => ENTRY.test(t)) ? 0.6 : 0) - i * 0.001
    return { s, src, score }
  }).sort((a, b) => b.score - a.score).slice(0, limit)
  const items: BriefingItem[] = scored.map(({ s, src }, i) => ({
    id: `S${i + 1}`, statement: s.statement, publisher: src?.publisher ?? s.sourceId, when: s.observedAt,
    reliability: src?.reliability ?? 0.5, region: s.region, url: src?.url ?? null, title: src?.title ?? null, retrievedAt: LANDSCAPE.scannedAt,
  }))
  const lines = items.map((it) => `- ${opts.cite ? `[${it.id}] ` : ''}${it.statement} [${it.publisher}, ${it.when}, reliability ${Math.round(it.reliability * 100)}%]`)
  const latest = scored.reduce<Date | null>((m, { s }) => { const d = new Date(s.observedAt.length === 4 ? `${s.observedAt}-01-01` : s.observedAt.length === 7 ? `${s.observedAt}-01` : s.observedAt); return !isNaN(d.getTime()) && (!m || d > m) ? d : m }, null)
  return { lines, items, observations: LANDSCAPE.signals.length, sources: new Set(scored.map(({ s }) => s.sourceId)).size, latest }
}
