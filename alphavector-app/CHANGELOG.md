# Changelog

## 2026-12-13 (2): Static market landscape, lower token cost

### Market
- The market is no longer scanned inside the app. `lib/market/landscape.json` holds 15 design career directions, 12 organisation types (product, GCC, IT services, consulting, agencies, startups, BFSI, healthcare, government, e-commerce, edtech, manufacturing), demand by experience band, India salary bands and 40 dated sources. A weekly scheduled scan outside the app updates it.
- The Market Intelligence agent (one of the longest AI calls) is replaced by `landscapeGraph`, which builds the same MarketGraph with no AI call. The market briefing for agents and the student plan reads the landscape. The daily cron no longer refreshes market data (job boards still crawl).
- `lib/market/landscape.test.ts` validates the file and every citation.

### Token cost
- Every request logs per-call tokens (input, output, thinking) and an estimated cost (`ops.token_usage`); `/api/health` shows average tokens and cost per Blueprint over 7 days.
- JSON mode on every JSON call, so fewer malformed replies and retries.
- A thin Blueprint is patched section by section instead of regenerated in full (full rewrite only when paths are missing).
- Evidence sorting uses a cheaper model with low thinking; growth planning and refine use low thinking. Judgement calls are unchanged.
- Prompts drop raw resume text and empty fields; the direction generator gets a slimmed market view.
- Building again with identical inputs reuses the last full-quality Blueprint on that device for 7 days.
- Daily limit of new analyses per person: 5 without an account, 10 signed in (BLUEPRINT_DAILY_LIMIT, BLUEPRINT_DAILY_LIMIT_SIGNED_IN).

## 2026-12-13: AI fallback, lighter-analysis notice, sign-in fixes

### AI providers
- Backup models are only called when their key is set. With no GROQ_API_KEY or OPENROUTER_API_KEY the real Gemini error is reported, not "401 Invalid API Key".
- Extraction (resume reading) uses Gemini when Groq is not configured or fails.
- Judgement calls get 80s on the first Gemini model and 115s in total. A timed-out model is skipped for 45s, not 5 minutes, so one slow reply no longer pushes every request onto weaker models.
- The agent team has a 175s deadline, so the single-call fallback always finishes inside the 300s function limit.

### Lighter analysis
- Each run records which providers answered. A backup model, or the agent team falling back, marks the Blueprint as the lighter analysis (`analysisQuality` on the Blueprint).
- The Blueprint shows a dismissible notice for the lighter analysis.
- The owner is alerted: every lighter run is an AuditEvent `ops.lite_analysis`; at most once an hour an email (RESEND_API_KEY, to OPS_ALERT_EMAIL or uxbyamit@gmail.com) and/or a webhook post (OPS_ALERT_WEBHOOK_URL). `/api/health` shows the count and key status.

### Fixes
- Interest suggestions say "Your work mentions" with the whole matched word ("prototyping", not "prototyp").
- Grounding rule: descriptions may not add goals, outcomes or metrics the person did not state.
- Google sign-in is hidden when it is not configured; the Save modal now fetches the Google URL instead of opening raw JSON.

## Unreleased (staging) - 2026-10-08

Blueprint areas 7, 15 and 19: deterministic scoring and schema contracts. Career Alpha flow and algorithm are unchanged.

### Career Direction
- Career Score is now computed in TypeScript (`lib/career-scoring.ts`), not by the model: `(0.40E + 0.40M + 0.20I) * (0.75 + 0.25C)`, with the documented E, M and I sub-weights.
- The model now returns candidate directions with 0-100 component sub-scores only. The app computes final scores and selects Safe, Growth and Bold by capability distance, so results are reproducible and auditable.
- Every candidate carries a `scoreBreakdown` (inputs, base score, confidence multiplier).
- Picks must be genuinely different directions: duplicate names are merged and near-duplicate names are not used for two bets.
- With fewer than three distinct directions the pipeline reports insufficient candidates instead of manufacturing a third bet.
- Removed two unused scoring helpers from `lib/v02-agents.ts`.

### Schema contracts
- Replaced every `z.any()` in `lib/agent-contracts.ts` with explicit schemas for capabilities, Career DNA dimensions, market directions, market evidence, capability requirements and career candidates.
- Missing numbers are rejected rather than turned into 0. Unknown enum labels fall back to the lowest-claim value (`core`, `weak_signal`, `current`, `uncertain`). A bare capability name keeps its name with score 0 and confidence 0.
- `zod` is now a direct dependency (it was only installed as a peer of other packages).

### Database (career intelligence)
- 28 new tables: ingestion (`SourceDocument`, `ExtractionRun`, `Role`, `Project`, `Education`, `SkillClaim`), analysis runs (`AnalysisRun`, `AgentOutput`, `Evidence`, `Capability`, `CareerDnaSnapshot`, `DnaDimension`, `MarketDirection`, `MarketSignal`, `CapabilityRequirement`, `CareerCandidate`, join tables), decisions and roadmap (`ChosenBet`, `Roadmap`, `RoadmapMilestone`, `MilestoneLink`, `UserCapabilityProgress`) and hygiene (`AuditEvent`, `Feedback`, `UsageLedger`).
- Re-analysis replaces the user's working run by default. "Save as version" (`POST /api/v02/runs/[id]/save`) keeps it, up to 20 versions. Raw agent output is purged after 90 days (daily cron, `CRON_SECRET` required); the structured tables are kept.
- Every candidate links to the evidence behind it. Evidence ids invented by a model are dropped rather than stored.
- A user's choices (`ChosenBet`) live outside the run so a re-run never overwrites them.
- Integrity fixes (backfilled, no rows dropped): enums for experience, challenge and asset types; `LearningPathEntry` and `LearningSession` use typed `experienceId` / `conceptId` / `challengeId` instead of `entityType` / `entityId` (CHECK: exactly one target); `(learningPathId, order)` unique; asset tags `TEXT[]`; mentor context JSONB; mentor chat moved to `MentorMessage`; duplicate `lastSeen` removed; `User.deletedAt`; indexes on every foreign key; cascade delete from `User`.
- `scripts/prisma_ddl.py` generates DDL and a schema fingerprint where the Prisma schema engine cannot be downloaded.
- Staging builds only migrate when the database endpoint equals `STAGING_DB_HOST_ALLOW`.

### Tooling and deployment
- `npm test` runs 38 unit tests for scoring, contracts and database row mapping.
- Staging: `scripts/vercel-build.sh` runs `prisma migrate deploy` only for production builds. See `docs/STAGING.md`.
- `package-lock.json` now includes `@sparticuz/chromium` and `playwright-core`, which were already in `package.json`.

## v0.1.0 - 2026-10-07

First working WingSpan release.

### Highlights
- Resume/document career extraction is working end-to-end.
- Career findings are surfaced before continuing to the Blueprint.
- Added a visible findings snapshot for extracted roles, projects, and skills.
- Hardened AI extraction against malformed or partial JSON responses.
- Added defensive normalization for career timeline and related extracted data.
- Added clear error states instead of allowing broken pipeline data to silently continue.
- Fixed the downstream Career Alpha pipeline handling.
- Production deployment is stable on the current release build.

### Release status
**v0.1.0 - First functional release**
