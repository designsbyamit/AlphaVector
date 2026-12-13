// lib/router.ts
// Unified LLM router — Gemini (primary), OpenRouter/DeepSeek (secondary), Groq (fallback)
// Data goes directly to each provider — OpenRouter only used when Gemini is quota-limited.

import Groq from 'groq-sdk'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { AsyncLocalStorage } from 'node:async_hooks'

export type RouterTask = 'extraction' | 'analysis' | 'blueprint' | 'mentor' | 'refine'

interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

// ── Provider helpers ────────────────────────────────────────────────────────

export type Provider = 'gemini' | 'openrouter' | 'groq'

const keyOf = (name: string) => (process.env[name] ?? '').trim()
export const hasGemini = () => !!keyOf('GEMINI_API_KEY')
export const hasOpenRouter = () => !!keyOf('OPENROUTER_API_KEY')
export const hasGroq = () => !!keyOf('GROQ_API_KEY')

function getGroq() {
  return new Groq({ apiKey: keyOf('GROQ_API_KEY') })
}

// ── Which providers answered this request ──────────────────────────────────
// Gemini is the deep-analysis engine. When a request had to use a backup model, the result is a
// lighter analysis: the routes read this trace to tell the person and to alert the owner.
/** Tokens one AI call used, so cost per Blueprint can be measured. */
export interface CallUsage { label: string; provider: Provider; model: string; input: number; output: number; thoughts: number }
interface Trace { providers: Set<Provider>; usage: CallUsage[] }
const trace = new AsyncLocalStorage<Trace>()

function record(p: Provider) { trace.getStore()?.providers.add(p) }
function recordUsage(u: CallUsage) { trace.getStore()?.usage.push(u) }

/** A short label for a call: the agent's name from its system prompt ("Aggregator Agent v0.2"). */
export function labelOf(system = ''): string {
  const m = system.match(/You are (?:an? )?(.{3,60}?)(?:\.\s|\.$|,|\n| -)/)
  return (m?.[1] ?? system.slice(0, 40)).trim()
}

type GeminiUsage = { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } | undefined
function recordGemini(label: string, model: string, u: GeminiUsage) {
  recordUsage({ label, provider: 'gemini', model, input: u?.promptTokenCount ?? 0, output: u?.candidatesTokenCount ?? 0, thoughts: u?.thoughtsTokenCount ?? 0 })
}

/** Run fn and report every provider that answered a call inside it, and the tokens each call used. */
export async function withProviderTrace<T>(fn: () => Promise<T>): Promise<{ value: T; providers: Provider[]; usage: CallUsage[] }> {
  const t: Trace = { providers: new Set(), usage: [] }
  const value = await trace.run(t, fn)
  return { value, providers: [...t.providers], usage: t.usage }
}

/** The providers used so far inside the current withProviderTrace call. */
export function providersSoFar(): Provider[] { return [...(trace.getStore()?.providers ?? [])] }
/** The token usage so far inside the current withProviderTrace call. */
export function usageSoFar(): CallUsage[] { return [...(trace.getStore()?.usage ?? [])] }

async function callOpenRouter(messages: ChatMessage[], model = 'deepseek/deepseek-chat', maxTokens = 4096): Promise<string> {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${keyOf('OPENROUTER_API_KEY')}`,
      'HTTP-Referer': 'https://alphavector.invalid',
      'X-Title': 'AlphaVector',
    },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens }),
  })
  const data = await res.json() as { choices?: { message?: { content?: string } }[]; error?: { message?: string } }
  if (!res.ok) throw new Error(data.error?.message ?? `OpenRouter ${res.status}`)
  return data.choices?.[0]?.message?.content ?? ''
}

// ── Gemini model chain ──────────────────────────────────────────────────────
// The configured model (GEMINI_MODEL) is tried first, then cheaper models that
// have free-tier quota. A model that fails with quota/not-found is skipped for a
// while so every later call doesn't pay for the same failure.

const DEFAULT_GEMINI_FALLBACKS = ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']
const DEAD_MODEL_MS = 15 * 60 * 1000
// One slow model must not eat the whole request; fail over to the next one.
const GEMINI_TIMEOUT_MS = 30_000
// Across the whole model chain, so the request ends well inside the 120s function limit.
const GEMINI_TOTAL_BUDGET_MS = 85_000
// Judgement calls (agents, Career Alpha, Blueprint) return long JSON. On the free tier a single
// reply can take over a minute, so they get more time before failing over.
const JUDGEMENT_FIRST_TIMEOUT_MS = 80_000
const JUDGEMENT_TOTAL_BUDGET_MS = 115_000
const deadModels = new Map<string, number>()

const firstLine = (v: string | undefined) => (v ?? '').split('\n')[0].trim()

export function geminiModelChain(env: Record<string, string | undefined> = process.env): string[] {
  const configured = firstLine(env.GEMINI_MODEL)
  const fallbacks = firstLine(env.GEMINI_FALLBACK_MODELS)
    ? firstLine(env.GEMINI_FALLBACK_MODELS).split(',').map((m) => m.trim()).filter(Boolean)
    : DEFAULT_GEMINI_FALLBACKS
  return [...new Set([configured, ...fallbacks].filter(Boolean))]
}

/** Errors where trying another model or provider can help (quota, missing model, overload). */
export function isRetryableProviderError(e: unknown): boolean {
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase()
  return /\b(429|404|403|500|502|503|504)\b/.test(msg) ||
    /quota|rate.?limit|resource_exhausted|unavailable|overloaded|not found|not supported|permission|deadline|timeout|timed out|abort|fetch failed/.test(msg)
}

/** The AI account is out of credits or billing is off: no retry helps until the owner tops up. */
export function isBillingError(e: unknown): boolean {
  return /\b402\b|payment required|prepayment|credits are depleted|billing/i.test(e instanceof Error ? e.message : String(e))
}

/** A message that is safe to show people. Raw provider errors stay in the logs. */
export function friendlyProviderError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (isBillingError(e)) return 'Our AI service is paused for a short while. Please try again in a few hours. Your projects are saved.'
  if (/429|quota|rate.?limit|resource_exhausted/i.test(msg)) {
    return 'Our AI service is at capacity right now. Please try again in a few minutes.'
  }
  if (isRetryableProviderError(e)) {
    return 'Our AI service is temporarily unavailable. Please try again in a few minutes.'
  }
  return msg.length > 300 ? msg.slice(0, 300) + '…' : msg
}

/** Model tried first for judgement-heavy steps (Career Alpha, Blueprint). Speed matters less there. */
export function qualityModel(env: Record<string, string | undefined> = process.env): string {
  return firstLine(env.GEMINI_QUALITY_MODEL) || 'gemini-3.8-flash'
}

/** Model for simple, structured steps (sorting evidence, planning resources): cheaper and faster. */
export function lightModel(env: Record<string, string | undefined> = process.env): string {
  return firstLine(env.GEMINI_LIGHT_MODEL) || 'gemini-3.5-flash-lite'
}

// Gemini 3 accepts a thinking level. If a model ever rejects the field, it is dropped for good.
let thinkingSupported = true
const isThinkingError = (e: unknown) => /thinking/i.test(e instanceof Error ? e.message : String(e)) && /\b400\b|invalid|unknown|not supported/i.test(e instanceof Error ? e.message : String(e))

function liveModels(prefer?: string): string[] {
  const now = Date.now()
  const chain = prefer ? [...new Set([prefer, ...geminiModelChain()])] : geminiModelChain()
  const alive = chain.filter((m) => (deadModels.get(m) ?? 0) < now)
  return alive.length ? alive : chain
}

/** The useful part of a Google SDK error: drop the long URL prefix, keep status and reason. */
export function errorTail(e: unknown, max = 400): string {
  const msg = e instanceof Error ? e.message : String(e)
  const i = msg.search(/\[\d{3} /)
  return (i >= 0 ? msg.slice(i) : msg).slice(0, max)
}

/** Per-minute limits recover quickly; daily quota, zero quota and missing models do not. */
export function deadForMs(e: unknown): number {
  const msg = e instanceof Error ? e.message : String(e)
  const hard = /limit: 0|PerDay|not found|404|not supported|permission|403/i.test(msg)
  // A timeout usually means a long reply on a busy model, not a broken one: skip it only briefly,
  // so one slow request does not push every other request onto a weaker model.
  const slow = /abort|timed out|timeout/i.test(msg)
  return hard ? DEAD_MODEL_MS : slow ? 45 * 1000 : 60 * 1000
}

function markDead(model: string, e: unknown) {
  deadModels.set(model, Date.now() + deadForMs(e))
  console.warn(`Gemini model ${model} unavailable: ${errorTail(e)}`)
}

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } }

export interface GenOptions {
  prefer?: string
  firstTimeoutMs?: number
  budgetMs?: number
  /** Ask for a JSON reply (no fences, no prose): fewer parse failures and retries. */
  json?: boolean
  /** light = less thinking. Thinking tokens are billed as output, the expensive side. */
  thinking?: 'low' | 'high'
  label?: string
}

/** Try each Gemini model in turn. Throws the last error if every model fails. */
export async function generateWithGemini(
  parts: GeminiPart[],
  systemInstruction?: string,
  opts: GenOptions = {},
): Promise<string> {
  const key = keyOf('GEMINI_API_KEY')
  if (!key) throw new Error('No Gemini key')
  const genAI = new GoogleGenerativeAI(key)
  let lastErr: unknown = new Error('No Gemini model configured')
  const deadline = Date.now() + (opts.budgetMs ?? GEMINI_TOTAL_BUDGET_MS)
  const models = liveModels(opts.prefer)
  const label = opts.label ?? labelOf(systemInstruction)
  for (const model of models) {
    const remaining = deadline - Date.now()
    if (remaining < 8_000) { lastErr = lastErr instanceof Error && /timed out|abort/i.test(lastErr.message) ? lastErr : new Error('Gemini time budget exhausted (timed out)'); break }
    const generationConfig: Record<string, unknown> = {}
    if (opts.json) generationConfig.responseMimeType = 'application/json'
    if (opts.thinking && thinkingSupported) generationConfig.thinkingConfig = { thinkingLevel: opts.thinking }
    const timeout = Math.min(model === models[0] && opts.firstTimeoutMs ? opts.firstTimeoutMs : GEMINI_TIMEOUT_MS, remaining)
    const run = async (config: Record<string, unknown>) => {
      const m = genAI.getGenerativeModel({ model, ...(systemInstruction ? { systemInstruction } : {}), ...(Object.keys(config).length ? { generationConfig: config as never } : {}) }, { timeout })
      const result = await m.generateContent(parts)
      const text = result.response.text()
      record('gemini')
      recordGemini(label, model, result.response.usageMetadata as GeminiUsage)
      return text
    }
    try {
      try {
        return await run(generationConfig)
      } catch (e) {
        if (!('thinkingConfig' in generationConfig) || !isThinkingError(e)) throw e
        thinkingSupported = false
        console.warn('Gemini rejected thinkingConfig; continuing without it:', errorTail(e, 160))
        const { thinkingConfig: _drop, ...rest } = generationConfig
        void _drop
        return await run(rest)
      }
    } catch (e) {
      lastErr = e
      if (!isRetryableProviderError(e)) throw e
      markDead(model, e)
    }
  }
  throw lastErr
}

/**
 * deep: main model, full thinking (judgement calls). lean: main model, low thinking (structured
 * planning). light: cheaper model, low thinking (sorting and extraction).
 */
export interface RouteOptions { json?: boolean; effort?: 'light' | 'lean' | 'deep' }

async function callGemini(systemPrompt: string, userPrompt: string, task: RouterTask, o: RouteOptions = {}): Promise<string> {
  const judgement = task === 'analysis' || task === 'blueprint'
  if (o.effort === 'light') {
    return generateWithGemini([{ text: userPrompt }], systemPrompt, { prefer: lightModel(), json: o.json, thinking: 'low', firstTimeoutMs: 60_000, budgetMs: JUDGEMENT_TOTAL_BUDGET_MS })
  }
  if (o.effort === 'lean') {
    return generateWithGemini([{ text: userPrompt }], systemPrompt, { prefer: qualityModel(), json: o.json, thinking: 'low', firstTimeoutMs: JUDGEMENT_FIRST_TIMEOUT_MS, budgetMs: JUDGEMENT_TOTAL_BUDGET_MS })
  }
  return generateWithGemini([{ text: userPrompt }], systemPrompt,
    judgement ? { prefer: qualityModel(), firstTimeoutMs: JUDGEMENT_FIRST_TIMEOUT_MS, budgetMs: JUDGEMENT_TOTAL_BUDGET_MS, json: o.json } : { json: o.json })
}

async function callGroq(systemPrompt: string, userPrompt: string, maxTokens: number): Promise<string> {
  if (!hasGroq()) throw new Error('GROQ_API_KEY is not set')
  const response = await getGroq().chat.completions.create({
    model: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  })
  record('groq')
  recordUsage({ label: labelOf(systemPrompt), provider: 'groq', model: response.model ?? 'groq', input: response.usage?.prompt_tokens ?? 0, output: response.usage?.completion_tokens ?? 0, thoughts: 0 })
  return response.choices[0]?.message?.content ?? '{}'
}

/**
 * Text + images. Gemini (all models) sees the images; if Gemini is unavailable the
 * text-only providers still get the full text prompt.
 */
export async function routeMultimodal(
  systemPrompt: string,
  userPrompt: string,
  images: { mimeType: string; data: string }[] = [],
  maxTokens = 8192,
): Promise<string> {
  try {
    return await generateWithGemini([{ text: userPrompt }, ...images.map((inlineData) => ({ inlineData }))], systemPrompt)
  } catch (e) {
    if (!isRetryableProviderError(e) && !String(e).includes('No Gemini key')) throw e
    console.warn('Gemini unavailable for multimodal call, falling back to text-only providers')
    return textFallback(systemPrompt, userPrompt, maxTokens, e)
  }
}

/**
 * Backup text models, in order. Providers without a key are skipped instead of being called with
 * an empty key (that only produced "401 Invalid API Key" and hid the real Gemini problem).
 */
async function textFallback(systemPrompt: string, userPrompt: string, maxTokens: number, primaryErr?: unknown): Promise<string> {
  if (hasOpenRouter()) {
    try {
      const text = await callOpenRouter(
        [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
        'deepseek/deepseek-chat',
        maxTokens,
      )
      record('openrouter')
      return text
    } catch (e) {
      console.warn('OpenRouter failed, falling back to Groq:', e instanceof Error ? e.message.slice(0, 80) : e)
    }
  }
  if (hasGroq()) return callGroq(systemPrompt, userPrompt, maxTokens)
  console.error('No backup AI provider is configured (set GROQ_API_KEY or OPENROUTER_API_KEY).')
  throw primaryErr ?? new Error('No AI provider available')
}

// ── Primary non-streaming call ───────────────────────────────────────────────
// Priority: Gemini → OpenRouter/DeepSeek → Groq

export async function routeCall(
  systemPrompt: string,
  userPrompt: string,
  task: RouterTask = 'analysis',
  maxTokens = 4096,
  opts: RouteOptions = {},
): Promise<string> {
  // Extraction prefers Groq (fast, cheap) when it is configured, and uses Gemini otherwise.
  if (task === 'extraction' && hasGroq()) {
    try {
      return await callGroq(systemPrompt, userPrompt, maxTokens)
    } catch (e) {
      console.warn('Groq extraction failed, using Gemini:', e instanceof Error ? e.message.slice(0, 120) : e)
    }
  }

  // Analysis/blueprint: Gemini model chain → OpenRouter/DeepSeek → Groq
  try {
    return await callGemini(systemPrompt, userPrompt, task, task === 'extraction' ? { ...opts, effort: opts.effort ?? 'light' } : opts)
  } catch (e) {
    if (!isRetryableProviderError(e) && !String(e).includes('No Gemini key')) throw e
    console.warn('All Gemini models unavailable, trying backup models:', errorTail(e, 160))
    return textFallback(systemPrompt, userPrompt, maxTokens, e)
  }
}

// ── Streaming call (blueprint) ───────────────────────────────────────────────
// Priority: Gemini model chain → OpenRouter streaming → Groq streaming

export async function* routeStream(
  systemPrompt: string,
  userPrompt: string,
  opts: { json?: boolean } = {},
): AsyncGenerator<string> {
  const geminiKey = keyOf('GEMINI_API_KEY')
  let geminiErr: unknown = new Error('No Gemini key')

  // Try Gemini streaming
  if (geminiKey) {
    const genAI = new GoogleGenerativeAI(geminiKey)
    for (const model of liveModels(qualityModel())) {
      let yielded = false
      try {
        const geminiModel = genAI.getGenerativeModel({ model, systemInstruction: systemPrompt, ...(opts.json ? { generationConfig: { responseMimeType: 'application/json' } } : {}) }, { timeout: 120_000 })
        const stream = await geminiModel.generateContentStream(userPrompt)
        for await (const chunk of stream.stream) {
          const text = chunk.text()
          if (text) { if (!yielded) record('gemini'); yielded = true; yield text }
        }
        recordGemini(labelOf(systemPrompt) || 'Blueprint', model, (await stream.response).usageMetadata as GeminiUsage)
        return
      } catch (e) {
        // Once text has gone out we can't restart on another model without duplicating it.
        if (yielded) throw e
        geminiErr = e
        markDead(model, e)
      }
    }
    console.warn('All Gemini models failed to stream, trying OpenRouter')
  }

  // Try OpenRouter streaming (DeepSeek)
  if (hasOpenRouter()) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${keyOf('OPENROUTER_API_KEY')}`,
          'HTTP-Referer': 'https://alphavector.invalid',
          'X-Title': 'AlphaVector',
        },
        body: JSON.stringify({
          model: 'deepseek/deepseek-chat',
          messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
          max_tokens: 8000,
          stream: true,
        }),
      })
      if (!res.ok) throw new Error(`OpenRouter ${res.status}`)
      const reader = res.body?.getReader()
      const decoder = new TextDecoder()
      if (!reader) throw new Error('No stream body')
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
          try {
            const data = JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string } }[] }
            const text = data.choices?.[0]?.delta?.content ?? ''
            if (text) { record('openrouter'); yield text }
          } catch { /* skip malformed */ }
        }
      }
      return
    } catch (e) {
      console.warn('OpenRouter stream failed, falling back to Groq:', e instanceof Error ? e.message.slice(0, 60) : e)
    }
  }

  // Groq fallback streaming
  if (!hasGroq()) {
    console.error('No backup AI provider is configured (set GROQ_API_KEY or OPENROUTER_API_KEY).')
    throw geminiErr
  }
  record('groq')
  const stream = await getGroq().chat.completions.create({
    model: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
    max_tokens: 8000,
    stream: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  })
  for await (const chunk of stream) {
    const text = chunk.choices[0]?.delta?.content ?? ''
    if (text) yield text
  }
}
