// lib/analysis-quality.ts
// Full or lighter analysis, from which providers answered. Pure: safe in tests and on the client.
import type { Provider } from '@/lib/router'

export type AnalysisTier = 'full' | 'lite'
export interface AnalysisQuality { tier: AnalysisTier; reasons: string[] }

/**
 * Full means Gemini answered every call and the agent team finished. Anything else (a backup model
 * answered, or the agent team fell back to the single-call analysis) is the lighter analysis.
 */
export function qualityOf(providers: Provider[], extraReasons: string[] = []): AnalysisQuality {
  const reasons = [...extraReasons]
  const backups = providers.filter((p) => p !== 'gemini')
  if (backups.length) reasons.push(`Answered by backup model: ${backups.join(', ')}`)
  return { tier: reasons.length ? 'lite' : 'full', reasons }
}

export function mergeQuality(a: AnalysisQuality | null | undefined, b: AnalysisQuality | null | undefined): AnalysisQuality {
  const reasons = [...new Set([...(a?.reasons ?? []), ...(b?.reasons ?? [])])]
  return { tier: reasons.length ? 'lite' : 'full', reasons }
}

