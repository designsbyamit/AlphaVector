import { test } from 'node:test'
import assert from 'node:assert/strict'
import raw from './landscape.json'
import { landscapeSchema, landscapeGraph, landscapeBriefing } from './landscape'
import { marketGraphSchema } from '../agent-contracts'

test('the stored market landscape matches its schema and every citation resolves', () => {
  const r = landscapeSchema.safeParse(raw)
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues.slice(0, 5)))
})

test('the landscape scan date is a real date', () => {
  const age = (Date.now() - new Date((raw as { scannedAt: string }).scannedAt).getTime()) / 86_400_000
  assert.ok(age < 365, 'scannedAt must be a real date')
})

test('a MarketGraph built from the landscape passes the agent contract, with 10-14 directions', () => {
  const g = landscapeGraph(['Senior Product Designer', 'AI products', 'design systems'], 'senior', ['India'])
  marketGraphSchema.parse(g)
  assert.ok(g.directions.length >= 10 && g.directions.length <= 14)
  assert.match(g.directions[0].name, /AI product|Design systems|Product design/)
})

test('experience band changes demand: leadership demand is high for leaders and near zero for early careers', () => {
  const lead = (band: 'early' | 'leader') => landscapeGraph(['head of design'], band).directions.find((d) => /Design leadership/.test(d.name))!
  assert.ok(lead('leader').currentDemand > lead('early').currentDemand + 20)
})

test('the entry-level briefing leads with entry-level signals and cites sources', () => {
  const b = landscapeBriefing(['India'], 8, { entryLevel: true, cite: true })
  assert.equal(b.items.length, 8)
  assert.ok(b.lines[0].startsWith('- [S1] '))
  assert.ok(b.items.slice(0, 3).some((i) => /junior|fresher|entry|Freshers/i.test(i.statement)))
  assert.ok(b.items.every((i) => i.url?.startsWith('https://')))
})
