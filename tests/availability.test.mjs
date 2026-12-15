import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildAvailabilityRequest,
  checkAvailability,
  interpretProbeStream,
  latestLocalCheckBoundary,
  localDateKey,
  nextLocalCheck,
  probeModelAvailability,
  readAvailabilityState,
  shouldCheckOnStartup,
  startDailyScheduler,
  writeAvailabilityState,
} from '../lib/availability.js'
import { OpenCodeFreeAdapter } from '../lib/adapter.js'

const recipe = {
  baseUrl: 'https://fixture.invalid/v1', apiKey: 'public', userAgent: 'opencode/latest/2.2.0/cli',
  client: 'cli', project: 'global', extraHeaders: {},
}
const sse = objects => objects.map(object => `data: ${JSON.stringify(object)}\n\n`).join('') + 'data: [DONE]\n\n'
const okChunk = { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }
const silent = { debug() {}, info() {}, warn() {}, error() {} }

test('local date keys and the 00:00 / 12:00 boundaries follow the local calendar', () => {
  const date = new Date(2026, 11, 15, 23, 59, 30)
  assert.equal(localDateKey(date), '2026-12-15')
  const next = nextLocalCheck(date)
  assert.equal(next.getFullYear(), 2026)
  assert.equal(next.getMonth(), 11)
  assert.equal(next.getDate(), 16)
  assert.equal(next.getHours(), 0)
  assert.equal(next.getMinutes(), 0)
  assert.equal(next.getSeconds(), 0)
  assert.equal(next.getMilliseconds(), 0)
  assert.ok(next.getTime() - date.getTime() <= 24 * 60 * 60 * 1000)
  const morning = new Date(2026, 11, 15, 9, 0, 0)
  assert.equal(nextLocalCheck(morning).getHours(), 12)
  assert.equal(nextLocalCheck(morning).getDate(), 15)
  const afternoon = new Date(2026, 11, 15, 13, 0, 0)
  assert.equal(nextLocalCheck(afternoon).getHours(), 0)
  assert.equal(nextLocalCheck(afternoon).getDate(), 16)
  assert.equal(nextLocalCheck(new Date(2026, 11, 15, 12, 0, 0)).getDate(), 16)
  assert.equal(latestLocalCheckBoundary(morning).getHours(), 0)
  assert.equal(latestLocalCheckBoundary(afternoon).getHours(), 12)
})

test('startup catch-up runs when no check exists or the latest 00:00/12:00 boundary is newer', () => {
  const now = new Date(2026, 11, 15, 12, 0, 0)
  assert.equal(shouldCheckOnStartup(undefined, now), true)
  const beforeNoon = { version: 1, checkedAt: new Date(2026, 11, 15, 11, 55, 0).toISOString(), localDate: '2026-12-15', models: {} }
  const afterNoon = { version: 1, checkedAt: new Date(2026, 11, 15, 12, 1, 0).toISOString(), localDate: '2026-12-15', models: {} }
  assert.equal(shouldCheckOnStartup(beforeNoon, now), true)
  assert.equal(shouldCheckOnStartup(afterNoon, now), false)
  const atMidnight = new Date(2026, 11, 16, 0, 1, 0)
  const beforeMidnight = { ...beforeNoon, checkedAt: new Date(2026, 11, 15, 23, 59, 0).toISOString() }
  assert.equal(shouldCheckOnStartup(beforeMidnight, atMidnight), true)
})

test('the probe body carries Code Mode shaped anchors, streaming, and an environment block', () => {
  const body = buildAvailabilityRequest('big-pickle', new Date(2026, 11, 15, 12, 0, 0))
  assert.equal(body.model, 'big-pickle')
  assert.equal(body.stream, true)
  assert.equal(body.max_completion_tokens, 1024)
  assert.deepEqual(body.tools.map(tool => tool.function.name), ['read', 'write', 'edit', 'glob', 'grep', 'websearch', 'execute'])
  for (const tool of body.tools) {
    assert.equal(tool.function.parameters.additionalProperties, false)
    assert.equal(tool.function.strict, false)
  }
  assert.match(body.messages[0].content, /<env>/)
  assert.match(body.messages[0].content, /Working directory:/)
  assert.equal(body.messages[1].role, 'user')
})

test('SSE interpretation rejects in-stream errors and incomplete responses even with HTTP 200', () => {
  assert.equal(interpretProbeStream(sse([okChunk])).available, true)
  assert.equal(interpretProbeStream(sse([{ choices: [{ delta: { content: 'hi' }, finish_reason: 'length' }] }])).available, true)
  const error = interpretProbeStream('data: {"error":{"type":"FreeUsageLimitError","message":"limit"}}\n\n')
  assert.equal(error.available, false)
  assert.equal(error.code, 'FreeUsageLimitError')
  const incomplete = interpretProbeStream('data: {"choices":[{"delta":{"content":"hal"}}]}\n\n')
  assert.equal(incomplete.available, false)
  assert.equal(incomplete.code, 'INCOMPLETE_STREAM')
})

test('a nightly check preserves a previous verdict only for transport failures', async t => {
  const models = [{ id: 'kept-free', name: 'Kept' }, { id: 'limited-free', name: 'Limited' }, { id: 'new-free', name: 'New' }]
  const previous = {
    version: 1, checkedAt: '2026-12-14T16:00:00.000Z', localDate: '2026-12-14',
    models: { 'kept-free': { available: true, checkedAt: '2026-12-14T16:00:00.000Z' } },
  }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.model)
    if (body.model === 'kept-free') throw new TypeError('temporary network failure')
    if (body.model === 'limited-free') {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'limit' } }), { status: 429 })
    }
    return new Response(sse([okChunk]), { status: 200 })
  })
  const snapshot = await checkAvailability({
    models, previous, recipe, fetchImpl: (url, init) => globalThis.fetch(url, init), timeoutMs: 1000,
    now: () => new Date(2026, 11, 15, 12, 0, 0), logger: silent,
  })
  assert.deepEqual(calls, ['kept-free', 'limited-free', 'new-free'])
  assert.equal(snapshot.localDate, '2026-12-15')
  assert.equal(snapshot.models['kept-free'].available, true)
  assert.equal(snapshot.models['kept-free'].code, 'TRANSPORT')
  assert.equal(snapshot.models['limited-free'].available, false)
  assert.equal(snapshot.models['limited-free'].status, 429)
  assert.equal(snapshot.models['new-free'].available, true)
})

test('probeModelAvailability reports an HTTP error without throwing', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ type: 'error', error: { type: 'RegionError', message: 'not available' } }), { status: 403 }))
  const result = await probeModelAvailability({
    model: { id: 'fixture-free', name: 'Fixture' }, recipe, fetchImpl: (url, init) => globalThis.fetch(url, init),
    timeoutMs: 1000, now: new Date(2026, 11, 15, 12, 0, 0),
  })
  assert.equal(result.available, false)
  assert.equal(result.code, 'RegionError')
  assert.equal(result.status, 403)
})

test('availability snapshots round-trip and corrupt files mean no history', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dsh-availability-'))
  try {
    const file = path.join(directory, 'nested', 'availability.json')
    const snapshot = {
      version: 1, checkedAt: '2026-12-15T04:00:00.000Z', localDate: '2026-12-15',
      models: { 'big-pickle': { available: true, checkedAt: '2026-12-15T04:00:00.000Z', status: 200 } },
    }
    writeAvailabilityState(file, snapshot)
    assert.deepEqual(readAvailabilityState(file), snapshot)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '{not json', 'utf8')
    assert.equal(readAvailabilityState(file), undefined)
    writeFileSync(file, JSON.stringify({ version: 1, checkedAt: 'x', localDate: 'y', models: { a: { available: 'yes' } } }))
    assert.equal(readAvailabilityState(file), undefined)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the scheduler catches up on start, then arms for the next local check boundary and stops cleanly', async () => {
  const now = new Date(2026, 11, 15, 9, 0, 0)
  let timer
  let runs = 0
  const stop = startDailyScheduler({
    run: async () => { runs++ }, shouldRunOnStart: () => true, now: () => now,
    setTimer: (callback, delayMs) => { timer = { callback, delayMs }; return { unref() {} } },
    clearTimer: () => { timer = undefined },
  })
  for (let i = 0; i < 5; i++) await Promise.resolve()
  assert.equal(runs, 1)
  assert.equal(timer.delayMs, nextLocalCheck(now).getTime() - now.getTime())
  const armed = timer
  armed.callback()
  for (let i = 0; i < 5; i++) await Promise.resolve()
  assert.equal(runs, 2)
  assert.ok(timer !== undefined)
  stop()
  assert.equal(timer, undefined)
})

test('adapter lists and prepares only allowed models, but still resolves metadata for hidden ids', async () => {
  const catalog = {
    async list() {
      return [{ id: 'allowed-free', name: 'Allowed' }, { id: 'hidden-free', name: 'Hidden' }, { id: 'unknown-free', name: 'Unknown' }]
    },
  }
  const adapter = new OpenCodeFreeAdapter(catalog, {
    providerRoute: 'opencode-bridge', recipe, requestTimeoutMs: 1000,
    modelAllowed: model => model.id === 'allowed-free' || model.id === 'unknown-free',
  })
  assert.deepEqual((await adapter.listModels('opencode-bridge')).map(model => model.id), ['allowed-free', 'unknown-free'])
  assert.equal((await adapter.resolveModel('opencode-bridge', 'hidden-free')).id, 'hidden-free')
  await assert.rejects(adapter.prepareCall('opencode-bridge', 'hidden-free'), error => error.code === 'MODEL_UNAVAILABLE')
  await adapter.prepareCall('opencode-bridge', 'allowed-free')
})
