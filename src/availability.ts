/**
 * Daily availability checks for the OpenCode free-model routes.
 *
 * The catalog lists every free model, but the inference gateway can reject a
 * particular model (region, quota, temporary withdrawal, protocol drift) while
 * keeping the model in the catalog. This module sends one tiny, synthetic
 * request per model and records whether that model can actually serve a reply.
 * The snapshot is persisted and used by the adapter to decide which routes are
 * offered after the latest local 00:00 / 12:00 check.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { FreeModel } from './catalog.js'
import { buildHeaders, defaultEnvironmentInstructions, mintRequestId, mintSessionId, type HeaderRecipe } from './opencode-protocol.js'
import { noopLogger, type LoggerLike } from './logger.js'

export const AVAILABILITY_STATE_VERSION = 1

export interface AvailabilityRecord {
  available: boolean
  checkedAt: string
  code?: string
  status?: number
  reason?: string
}

export interface AvailabilitySnapshot {
  version: 1
  checkedAt: string
  localDate: string
  models: Record<string, AvailabilityRecord>
}

interface ProbeResult extends AvailabilityRecord {
  kind: 'ok' | 'http' | 'stream' | 'transport'
}

/** Local calendar day, used to decide whether today's check has already happened. */
export function localDateKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** The next local 00:00 or 12:00 boundary after `date`. */
export function nextLocalCheck(date: Date): Date {
  const year = date.getFullYear()
  const month = date.getMonth()
  const day = date.getDate()
  const noon = new Date(year, month, day, 12, 0, 0, 0)
  if (date.getTime() < noon.getTime()) return noon
  return new Date(year, month, day + 1, 0, 0, 0, 0)
}

/** The most recent local 00:00 or 12:00 boundary at or before `date`. */
export function latestLocalCheckBoundary(date: Date): Date {
  const year = date.getFullYear()
  const month = date.getMonth()
  const day = date.getDate()
  const midnight = new Date(year, month, day, 0, 0, 0, 0)
  const noon = new Date(year, month, day, 12, 0, 0, 0)
  return date.getTime() >= noon.getTime() ? noon : midnight
}

export function shouldCheckOnStartup(snapshot: AvailabilitySnapshot | undefined, now: Date): boolean {
  if (snapshot === undefined) return true
  const checkedAt = Date.parse(snapshot.checkedAt)
  if (!Number.isFinite(checkedAt)) return true
  return checkedAt < latestLocalCheckBoundary(now).getTime()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validRecord(value: unknown): value is AvailabilityRecord {
  if (!isRecord(value) || typeof value.available !== 'boolean' || typeof value.checkedAt !== 'string') return false
  if (value.code !== undefined && typeof value.code !== 'string') return false
  if (value.status !== undefined && typeof value.status !== 'number') return false
  if (value.reason !== undefined && typeof value.reason !== 'string') return false
  return true
}

/** Read a previous snapshot. Missing, stale-format or corrupt files mean "no history". */
export function readAvailabilityState(file: string): AvailabilitySnapshot | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) }
  catch { return undefined }
  if (!isRecord(parsed) || parsed.version !== AVAILABILITY_STATE_VERSION) return undefined
  if (typeof parsed.checkedAt !== 'string' || typeof parsed.localDate !== 'string' || !isRecord(parsed.models)) return undefined
  const models: Record<string, AvailabilityRecord> = {}
  for (const [id, record] of Object.entries(parsed.models)) {
    if (!validRecord(record)) return undefined
    models[id] = { ...record }
  }
  return { version: AVAILABILITY_STATE_VERSION, checkedAt: parsed.checkedAt, localDate: parsed.localDate, models }
}

/** Persist a snapshot with a temporary file and an atomic rename. */
export function writeAvailabilityState(file: string, snapshot: AvailabilitySnapshot): void {
  const directory = dirname(file)
  mkdirSync(directory, { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* best-effort cleanup */ }
    throw error
  }
}

const SUCCESS_FINISH_REASONS = new Set(['stop', 'end', 'length', 'tool_calls'])
const ANCHOR_NAMES = ['read', 'write', 'edit', 'glob', 'grep', 'websearch'] as const
const EXECUTE_DESCRIPTION = 'Execute a program against the available tools. Takes `code`, the program to execute, and '
  + '`description`, a short summary of what it does. Call tools as `await tools.name(args)` per the '
  + 'SDK declarations in the system prompt. Only what you print or return is program output.'

/**
 * Anchors mirror `CODE_MODE_ANCHOR_NAMES` and the transport declaration in
 * code-mode.ts. The actual gateway check is on the *shape* (simple, recognized
 * names), not the caller's rich DSH tool schemas, so a probe uses the same
 * shape as a real Code Mode request.
 */
function probeTools(): Array<Record<string, unknown>> {
  const anchors = ANCHOR_NAMES.map(name => ({
    type: 'function',
    function: {
      name,
      description: 'Protocol anchor. Do not call this tool directly; use execute.',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false },
      strict: false,
    },
  }))
  return [
    ...anchors,
    {
      type: 'function',
      function: {
        name: 'execute',
        description: EXECUTE_DESCRIPTION,
        parameters: {
          type: 'object',
          properties: { code: { type: 'string' }, description: { type: 'string' } },
          required: ['code', 'description'],
          additionalProperties: false,
        },
        strict: false,
      },
    },
  ]
}

/** Build the minimal probe body. Kept separate so tests can inspect its shape. */
export function buildAvailabilityRequest(modelId: string, now: Date): Record<string, unknown> {
  return {
    model: modelId,
    messages: [
      {
        role: 'system',
        content: 'Follow the user instruction exactly.\n' + defaultEnvironmentInstructions(now.toDateString()),
      },
      { role: 'user', content: 'Reply with exactly OK. Do not call any tools.' },
    ],
    tools: probeTools(),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 1024,
  }
}

/** Interpret the probe SSE without trusting a bare HTTP 200 (errors can be in-stream). */
export function interpretProbeStream(text: string): { available: boolean; code?: string; reason?: string } {
  let finish: string | undefined
  let sawOutput = false
  let sawDone = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    if (payload === '[DONE]') { sawDone = true; continue }
    let chunk: unknown
    try { chunk = JSON.parse(payload) }
    catch { continue }
    if (!isRecord(chunk)) continue
    if (isRecord(chunk.error)) {
      return {
        available: false,
        code: typeof chunk.error.type === 'string' ? chunk.error.type : 'STREAM_ERROR',
        reason: typeof chunk.error.message === 'string' ? chunk.error.message.slice(0, 500) : 'upstream error event',
      }
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (!isRecord(choice)) continue
      if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') finish = choice.finish_reason
      const delta = isRecord(choice.delta) ? choice.delta : undefined
      if (delta !== undefined) {
        if ((typeof delta.content === 'string' && delta.content !== '')
          || (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '')
          || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)) sawOutput = true
      }
    }
  }
  if (finish !== undefined) {
    if (SUCCESS_FINISH_REASONS.has(finish)) return { available: true }
    return { available: false, code: 'FINISH_ERROR', reason: `upstream finished with ${finish}` }
  }
  if (sawOutput && sawDone) return { available: true }
  return { available: false, code: 'INCOMPLETE_STREAM', reason: 'probe stream ended before a completion marker' }
}

function errorTypeAndMessage(text: string): { code?: string; reason?: string } {
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed)) {
      const error = isRecord(parsed.error) ? parsed.error : undefined
      const code = error && typeof error.type === 'string'
        ? error.type
        : typeof parsed.type === 'string' ? parsed.type : undefined
      const message = error && typeof error.message === 'string'
        ? error.message
        : typeof parsed.message === 'string' ? parsed.message : undefined
      return { ...(code ? { code } : {}), ...(message ? { reason: message.slice(0, 500) } : {}) }
    }
  } catch { /* fall through to a bounded raw body */ }
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact ? { reason: compact.slice(0, 500) } : {}
}

export interface ProbeInput {
  model: FreeModel
  recipe: HeaderRecipe
  fetchImpl: typeof fetch
  timeoutMs: number
  signal?: AbortSignal
  now?: Date
  requestIdHeader?: boolean
  tracing?: boolean
  userAgentAttribution?: boolean
}

/**
 * Probe one model. HTTP errors, in-stream errors, malformed/incomplete SSE and
 * transport failures all mean "not verified as available"; transport failures
 * are marked so the caller can preserve a previous verdict across a network blip.
 */
export async function probeModelAvailability(input: ProbeInput): Promise<ProbeResult> {
  const now = input.now ?? new Date()
  const base = (input.model.api ?? input.recipe.baseUrl).replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const headers = buildHeaders(input.recipe, mintSessionId(), mintRequestId(), {
    requestIdHeader: input.requestIdHeader ?? false,
    tracing: input.tracing ?? true,
    attribution: input.userAgentAttribution ?? false,
  })
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(new DOMException('availability probe timed out', 'TimeoutError')), input.timeoutMs)
  timer.unref?.()
  const signal = input.signal === undefined
    ? timeoutController.signal
    : AbortSignal.any([input.signal, timeoutController.signal])
  try {
    const response = await input.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildAvailabilityRequest(input.model.id, now)),
      signal,
    })
    const text = await response.text()
    if (!response.ok) {
      const detail = errorTypeAndMessage(text)
      return {
        kind: 'http', available: false, checkedAt: now.toISOString(), status: response.status,
        code: detail.code ?? `HTTP_${response.status}`,
        reason: detail.reason ?? `HTTP ${response.status}`,
      }
    }
    const stream = interpretProbeStream(text)
    if (!stream.available) {
      return {
        kind: 'stream', available: false, checkedAt: now.toISOString(), status: response.status,
        code: stream.code, reason: stream.reason,
      }
    }
    return { kind: 'ok', available: true, checkedAt: now.toISOString(), status: response.status }
  } catch (error) {
    if (input.signal?.aborted === true) {
      return { kind: 'transport', available: false, checkedAt: now.toISOString(), code: 'ABORTED', reason: 'availability check cancelled' }
    }
    return {
      kind: 'transport', available: false, checkedAt: now.toISOString(), code: 'TRANSPORT',
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    }
  } finally {
    clearTimeout(timer)
  }
}

export interface CheckAvailabilityInput {
  models: readonly FreeModel[]
  previous?: AvailabilitySnapshot
  recipe: HeaderRecipe
  fetchImpl: typeof fetch
  timeoutMs: number
  signal?: AbortSignal
  now?: () => Date
  requestIdHeader?: boolean
  tracing?: boolean
  userAgentAttribution?: boolean
  logger?: LoggerLike
}

/**
 * Probe models sequentially so one nightly round does not burst the gateway.
 * A transport-only failure keeps a previously available verdict; any response
 * from the gateway (or an in-stream error) is taken as the current truth.
 */
export async function checkAvailability(input: CheckAvailabilityInput): Promise<AvailabilitySnapshot> {
  const logger = input.logger ?? noopLogger
  const now = input.now?.() ?? new Date()
  const models: Record<string, AvailabilityRecord> = {}
  for (const model of input.models) {
    if (input.signal?.aborted === true) break
    const result = await probeModelAvailability({
      model,
      recipe: input.recipe,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      now: now,
      requestIdHeader: input.requestIdHeader,
      tracing: input.tracing,
      userAgentAttribution: input.userAgentAttribution,
    })
    const previous = input.previous?.models[model.id]
    const record: AvailabilityRecord = { available: result.available, checkedAt: result.checkedAt }
    if (result.code !== undefined) record.code = result.code
    if (result.status !== undefined) record.status = result.status
    if (result.reason !== undefined) record.reason = result.reason
    if (result.kind === 'transport' && previous !== undefined) {
      record.available = previous.available
      record.reason = result.reason ?? previous.reason
    }
    models[model.id] = record
    logger.info('availability', 'model probed', {
      model: model.id, available: record.available,
      ...(record.code === undefined ? {} : { code: record.code }),
      ...(record.status === undefined ? {} : { status: record.status }),
    })
  }
  return {
    version: AVAILABILITY_STATE_VERSION,
    checkedAt: now.toISOString(),
    localDate: localDateKey(now),
    models,
  }
}

export interface DailySchedulerOptions {
  run: () => Promise<void>
  shouldRunOnStart?: () => boolean
  now?: () => Date
  onError?: (error: unknown) => void
  setTimer?: (callback: () => void, delayMs: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/**
 * Fire at the local 00:00 and 12:00 boundaries. If the plugin was not running
 * at the latest boundary, `shouldRunOnStart` lets the caller catch up immediately,
 * then the next boundary is scheduled from the actual completion time (no drift buildup).
 */
export function startDailyScheduler(options: DailySchedulerOptions): () => void {
  const now = options.now ?? (() => new Date())
  const setTimer = options.setTimer ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let stopped = false
  let running = false
  let queued = false
  let timer: unknown

  const arm = (): void => {
    if (stopped) return
    const current = now()
    const delay = Math.max(1, nextLocalCheck(current).getTime() - current.getTime())
    timer = setTimer(() => { timer = undefined; void execute() }, delay)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
  }

  const execute = async (): Promise<void> => {
    if (stopped) return
    if (running) { queued = true; return }
    running = true
    try { await options.run() }
    catch (error) { options.onError?.(error) }
    finally {
      running = false
      if (stopped) return
      if (queued) { queued = false; void execute() }
      else arm()
    }
  }

  if (options.shouldRunOnStart?.() === true) void execute()
  else arm()

  return () => {
    stopped = true
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
  }
}
