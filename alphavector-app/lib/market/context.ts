
// A short, cited market briefing for the agents and the student plan.

export interface BriefingItem { id: string; statement: string; publisher: string; when: string; reliability: number; region: string; url: string | null; title: string | null; retrievedAt: string | null }
export interface MarketBriefing { lines: string[]; items: BriefingItem[]; observations: number; sources: number; latest: Date | null }


/**
 * The market briefing now comes from the stored landscape (lib/market/landscape.json), researched
 * and refreshed weekly outside the app. The market database and its in-app refresh are no longer read.
 */
export async function getMarketBriefing(regions: string[] = [], limit = 36, opts: { entryLevel?: boolean; cite?: boolean } = {}): Promise<MarketBriefing> {
  const { landscapeBriefing } = await import('./landscape')
  return landscapeBriefing(regions, limit, opts)
}
