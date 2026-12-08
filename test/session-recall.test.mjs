// Unit and integration-style tests for @local/dsh-session-recall.
//
// The pure half runs against hand-built events that mirror the shapes the Host
// writes. The last test, when a real session log can be found, replays one and
// asserts the two tools behave on actual data (it is skipped otherwise).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import {
  DEFAULT_PARTS,
  PARTS,
  compileMatcher,
  eventPart,
  eventUnits,
  outlineTurns,
  readTurn,
  resolveTurn,
  searchHistory,
  segment,
  summarize,
} from '../history.js'
import { apply, inject, name } from '../index.js'

const BASE = 1795761469000
/** @param seq - sequence number. @param type - event type. @param data - payload. */
function ev(seq, type, data) {
  return { seq, time: BASE + seq * 1000, type, data }
}

/** @param text - text. */
function textBlock(text) {
  return { type: 'text', text }
}

const BIG = 'scale'.repeat(4000) // 20 000 chars, above the read default cap

const events = [
  ev(0, 'permission/preset', { preset: 'danger-full-access' }),
  ev(1, 'sandbox/mode', { mode: 'workspace-write' }),
  ev(2, 'turn/start', { turn: 1 }),
  ev(3, 'step/start', { turn: 1, step: 1 }),
  ev(4, 'system/message', { turn: 1, step: 1, message: { role: 'system', content: [textBlock('SYSTEM PROMPT: answer tersely')] } }),
  ev(5, 'user/message', { content: [textBlock('Find the widget\nin the shelf, and remember I dislike long answers')], source: { kind: 'user' }, role: 'user', id: 'u1' }),
  ev(6, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'The human wants the widget location; they dislike long answers.' },
        textBlock('Looking.'),
        { type: 'tool-call', id: 'c1', name: 'grep', arguments: '{"pattern":"widget"}' },
      ],
    },
    usage: { inputTokens: 11, outputTokens: 7 },
    stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: 'Look' } }],
  }),
  ev(7, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'grep', arguments: '{"pattern":"widget"}' }),
  ev(8, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [textBlock('shelf.txt: widget = 42')] } }),
  ev(9, 'step/end', { turn: 1, step: 1 }),
  ev(10, 'step/start', { turn: 1, step: 2 }),
  ev(11, 'assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [textBlock('The widget equals 42.')] } }),
  ev(12, 'step/end', { turn: 1, step: 2 }),
  ev(13, 'turn/end', { turn: 1 }),
  ev(14, 'turn/start', { turn: 2 }),
  ev(15, 'step/start', { turn: 2, step: 1 }),
  ev(16, 'user/message', { content: [textBlock('Now dump the whole table')], source: { kind: 'user' }, role: 'user', id: 'u2' }),
  ev(17, 'assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [textBlock(BIG)] } }),
  ev(18, 'step/end', { turn: 2, step: 1 }),
  ev(19, 'compaction/start', { compactionId: 'z1', turn: 2 }),
  ev(20, 'compaction/summary', { compactionId: 'z1', summary: [textBlock('SUMMARY: the user asked about the widget and then about a table')] }),
  ev(21, 'compaction/end', { compactionId: 'z1', turn: 2 }),
  ev(22, 'turn/end', { turn: 2 }),
  ev(23, 'job/registered', { jobId: 'pwsh-1', kind: 'pwsh', label: 'List the shelf' }),
  ev(24, 'job/settled', { jobId: 'pwsh-1', status: 'completed' }),
]

const HEADER = { id: 'session-own', version: 4, createdAt: BASE, cwd: 'C:\\work\\widgets', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }

/** @param list - events. @param options - overrides. */
function tools(list = events, options = {}) {
  const registered = []
  const query = {
    readSession: async (id) => {
      if (options.failRead === true) throw new Error('persistence unreadable')
      if (options.otherHeader !== undefined && id !== HEADER.id) {
        return { session: options.otherHeader, inheritedEventCount: 0, events: [] }
      }
      return { session: HEADER, inheritedEventCount: 0, events: list }
    },
  }
  const ctx = {
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
    get: (service) => (service === 'sessionQuery' ? query : undefined),
    effect: (factory) => factory(),
  }
  apply(ctx)
  const byName = new Map(registered.map((definition) => [definition.name, definition]))
  return { registered, byName }
}

const agent = { session: { id: HEADER.id, header: HEADER } }

/** @param args - tool arguments. @param exec - execution overrides. */
async function callSearch(args, exec = { agent }) {
  const { byName } = tools()
  return JSON.parse(await byName.get('session_history_search').execute(args, exec))
}

/** @param args - tool arguments. @param exec - execution overrides. */
async function callRead(args, exec = { agent }) {
  const { byName } = tools()
  return JSON.parse(await byName.get('session_history_read').execute(args, exec))
}

test('plugin exports the expected loader metadata', () => {
  assert.equal(name, 'session-recall')
  assert.deepEqual(inject, ['tools'])
})

test('segment attributes every payload event to a turn and step', () => {
  const { turns, entries } = segment(events)
  assert.deepEqual(turns.map((turn) => turn.turn), [0, 1, 2])
  // Turn 0 holds the preamble before the first turn/start.
  assert.deepEqual(turns[0].entries.map((entry) => entry.event.type), ['permission/preset', 'sandbox/mode'])
  assert.equal(turns[1].steps, 2)
  assert.equal(turns[1].entries.length, 6)
  // A job settled after turn/end stays attached to the turn that was open.
  const late = entries.filter((entry) => entry.event.type.startsWith('job/'))
  assert.deepEqual(late.map((entry) => entry.turn), [2, 2])
  assert.equal(entries.some((entry) => entry.event.type === 'step/start'), false)
})

test('eventPart maps every event kind onto a content kind', () => {
  assert.equal(eventPart({ type: 'user/message', data: { source: { kind: 'user' } } }), 'user')
  assert.equal(eventPart({ type: 'user/message', data: { source: { kind: 'goal' } } }), 'injected')
  assert.equal(eventPart({ type: 'user/message', data: { source: { kind: 'runtime-context' } } }), 'injected')
  assert.equal(eventPart({ type: 'user/message', data: { content: [] } }), 'user')
  assert.equal(eventPart({ type: 'assistant/message', data: {} }), 'assistant')
  assert.equal(eventPart({ type: 'system/message', data: {} }), 'system')
  assert.equal(eventPart({ type: 'developer/message', data: {} }), 'system')
  assert.equal(eventPart({ type: 'tool/call', data: {} }), 'tool_call')
  assert.equal(eventPart({ type: 'tool/result', data: {} }), 'tool_result')
  assert.equal(eventPart({ type: 'compaction/summary', data: {} }), 'compaction')
  assert.equal(eventPart({ type: 'job/registered', data: {} }), 'other')
  assert.equal(PARTS.length, 9)
  assert.deepEqual(DEFAULT_PARTS, PARTS.filter((part) => part !== 'other'))
})

test('harness-injected user-role context is its own kind, not human input', () => {
  const goal = ev(30, 'user/message', {
    content: [textBlock('<goal_round> Objective: ship the widget')],
    source: { kind: 'goal' },
    role: 'user',
    id: 'g1',
  })
  const log = [...events, goal]
  const { entries } = segment(log)
  const search = (parts) => searchHistory(entries, {
    matcher: compileMatcher('ship the widget'),
    parts: new Set(parts),
    limit: 10,
    snippetChars: 30,
    signal: undefined,
  }).hits
  assert.equal(search(['user']).length, 0)
  assert.equal(search(['injected']).length, 1)
  assert.equal(search(['injected'])[0].part, 'injected')
  assert.match(search(['injected'])[0].label, /injected context: goal/u)
})

test('an assistant message yields reasoning and text units but no duplicated tool call', () => {
  const message = events.find((event) => event.type === 'assistant/message' && event.data.step === 1)
  const units = eventUnits(message)
  assert.deepEqual(units.map((unit) => unit.part), ['reasoning', 'assistant'])
  assert.match(units[0].text, /widget location/u)
})

test('outline lists each turn with its user preview and tools', () => {
  const { turns } = segment(events)
  const outline = outlineTurns(turns)
  assert.deepEqual(outline.rows.map((row) => row.turn), [0, 1, 2])
  assert.equal(outline.total, 3)
  assert.equal(outline.shownFrom, 0)
  assert.equal(outline.shownTo, 2)
  assert.match(outline.rows[1].user, /Find the widget in the shelf/u)
  assert.deepEqual(outline.rows[1].tools, ['grep'])
  assert.equal(outline.rows[1].steps, 2)
})

test('the outline is a window and says which turns it covers', () => {
  const { turns } = segment(events)
  const newest = outlineTurns(turns, { limit: 1 })
  assert.deepEqual(newest.rows.map((row) => row.turn), [2])
  assert.equal(newest.total, 3)

  const window = outlineTurns(turns, { limit: 1, from: 1, to: 1 })
  assert.deepEqual(window.rows.map((row) => row.turn), [1])
  assert.equal(window.shownFrom, 1)
  assert.equal(window.shownTo, 1)
})

test('a literal query matches across a line break', () => {
  const { entries } = segment(events)
  const matcher = compileMatcher('widget in the shelf')
  const result = searchHistory(entries, {
    matcher,
    parts: new Set(['user']),
    limit: 10,
    snippetChars: 40,
    signal: undefined,
  })
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].turn, 1)
  assert.equal(result.hits[0].part, 'user')
  assert.match(result.hits[0].snippet, /Find the widget in the shelf/u)
})

test('parts restricts which content kinds a search can see', () => {
  const { entries } = segment(events)
  const search = (parts) => searchHistory(entries, {
    matcher: compileMatcher('widget'),
    parts: new Set(parts),
    limit: 50,
    snippetChars: 30,
    signal: undefined,
  }).hits.map((hit) => hit.part)

  assert.deepEqual(search(['user']), ['user'])
  assert.deepEqual(search(['reasoning']), ['reasoning'])
  assert.equal(search(['tool_result']).length, 1)
  assert.equal(search(['system']).length, 0)
  assert.ok(search(['compaction']).length >= 0)
  // The phrase only exists in the compaction summary.
  const summary = searchHistory(entries, {
    matcher: compileMatcher('then about a table'),
    parts: new Set(['compaction']),
    limit: 10,
    snippetChars: 30,
    signal: undefined,
  })
  assert.equal(summary.hits.length, 1)
  assert.equal(summary.hits[0].event, 'compaction/summary')
})

test('a broad query stops at the limit and says so', () => {
  const { entries } = segment(events)
  const result = searchHistory(entries, {
    matcher: compileMatcher('e'),
    parts: new Set(DEFAULT_PARTS),
    limit: 2,
    snippetChars: 20,
    signal: undefined,
  })
  assert.equal(result.hits.length, 2)
  assert.equal(result.more, true)
})

test('compileMatcher rejects empty and over-long queries', () => {
  assert.throws(() => compileMatcher('   '), /non-whitespace/u)
  assert.throws(() => compileMatcher('x'.repeat(501)), /at most 500/u)
  assert.throws(() => compileMatcher('([', { regex: true }), /invalid regular expression/u)
  assert.ok(compileMatcher('widget', { caseSensitive: true }).source === 'widget')
  assert.equal(compileMatcher('a  b').source, 'a\\s+b')
})

test('readTurn returns raw payloads for every default kind and counts what it elided', () => {
  const { turns } = segment(events)
  const turn = resolveTurn(turns, 1)
  const payload = readTurn(turn, {
    parts: new Set(DEFAULT_PARTS),
    maxTextChars: 20000,
    includeStream: false,
  })
  assert.equal(payload.turn, 1)
  assert.deepEqual(payload.steps.map((step) => step.step), [1, 2])
  const kinds = new Set(payload.steps.flatMap((step) => step.events.map((event) => event.part)))
  for (const part of ['user', 'system', 'assistant', 'tool_call', 'tool_result']) assert.ok(kinds.has(part), part)
  const reasonings = payload.steps
    .flatMap((step) => step.events)
    .filter((event) => event.type === 'assistant/message')
    .flatMap((event) => event.data.message.content)
    .filter((block) => block.type === 'reasoning')
  assert.equal(reasonings.length, 1, 'reasoning stays inside its assistant event')
  assert.match(reasonings[0].text, /dislike long answers/u)
  assert.equal(payload.elided, undefined)
  assert.deepEqual(payload.omitted.length, 1)
  assert.match(payload.omitted[0], /stream/u)
  const assistant = payload.steps[0].events.find((event) => event.type === 'assistant/message')
  assert.equal(Object.hasOwn(assistant.data, 'stream'), false)
  assert.equal(assistant.data.usage.inputTokens, 11)
  const result = payload.steps[0].events.find((event) => event.type === 'tool/result')
  assert.equal(result.tool, 'grep')
  assert.match(result.data.message.content[0].text, /widget = 42/u)
})

test('bookkeeping events are elided by default and counted', () => {
  const { turns } = segment(events)
  const payload = readTurn(resolveTurn(turns, 2), {
    parts: new Set(DEFAULT_PARTS),
    maxTextChars: 20000,
    includeStream: false,
  })
  assert.equal(payload.elided.other, 2) // the two job events logged after turn/end
  const withOther = readTurn(resolveTurn(turns, 2), {
    parts: new Set([...DEFAULT_PARTS, 'other']),
    maxTextChars: 20000,
    includeStream: false,
  })
  assert.equal(withOther.elided, undefined)
  assert.deepEqual(
    withOther.steps.flatMap((step) => step.events.filter((event) => event.type.startsWith('job/')).map((event) => event.type)),
    ['job/registered', 'job/settled'],
  )
})

test('include_stream keeps the assistant token stream', () => {
  const { turns } = segment(events)
  const payload = readTurn(resolveTurn(turns, 1), {
    parts: new Set(['assistant']),
    maxTextChars: 20000,
    includeStream: true,
  })
  const assistant = payload.steps[0].events.find((event) => event.type === 'assistant/message')
  assert.equal(Array.isArray(assistant.data.stream), true)
  assert.equal(payload.omitted, undefined)
})

test('long text values are cut with an explicit marker', () => {
  const { turns } = segment(events)
  const payload = readTurn(resolveTurn(turns, 2), {
    parts: new Set(['assistant']),
    maxTextChars: 1000,
    includeStream: false,
  })
  const text = payload.steps[0].events[0].data.message.content[0].text
  assert.ok(text.length < BIG.length)
  assert.match(text, /truncated 19000 of 20000 chars/u)
  assert.equal(payload.truncatedStrings, 1)
})

test('step and seq bounds narrow one turn', () => {
  const { turns } = segment(events)
  const payload = readTurn(resolveTurn(turns, 1), {
    parts: new Set(DEFAULT_PARTS),
    step: 2,
    seqFrom: 11,
    seqTo: 11,
    maxTextChars: 20000,
    includeStream: false,
  })
  assert.deepEqual(payload.steps.map((step) => step.step), [2])
  assert.deepEqual(payload.steps[0].events.map((event) => event.seq), [11])
})

test('resolveTurn accepts negatives and rejects an unknown turn', () => {
  const { turns } = segment(events)
  assert.equal(resolveTurn(turns, -1).turn, 2)
  assert.equal(resolveTurn(turns, 0).turn, 0)
  assert.throws(() => resolveTurn(turns, 9), /does not exist/u)
})

test('both tool definitions stay inside the supported schema subset', () => {
  const { registered } = tools()
  assert.deepEqual(registered.map((definition) => definition.name), ['session_history_search', 'session_history_read'])
  const allowed = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title'])
  const walk = (node, at) => {
    for (const key of Object.keys(node)) assert.ok(allowed.has(key), `${at}.${key} is outside the supported subset`)
    if (node.properties !== undefined) for (const [key, child] of Object.entries(node.properties)) walk(child, `${at}.${key}`)
    if (node.items !== undefined) walk(node.items, `${at}[]`)
    if (node.oneOf !== undefined) node.oneOf.forEach((child, index) => walk(child, `${at}|${index}`))
  }
  for (const definition of registered) {
    walk(definition.parameters, definition.name)
    assert.equal(definition.output.schema.type, 'string')
    assert.equal(typeof definition.output.render, 'function')
  }
  const readDefinition = registered.find((definition) => definition.name === 'session_history_read')
  assert.deepEqual(readDefinition.parameters.required, ['turn'])
})

test('search tool: outline mode, hits, and unknown-part rejection', async () => {
  const outline = await callSearch({})
  assert.equal(outline.mode, 'outline')
  assert.equal(outline.session.id, HEADER.id)
  assert.equal(outline.session.cwd, HEADER.cwd)
  assert.equal(outline.turns.length, 3)

  const hits = await callSearch({ query: 'widget', parts: ['user'] })
  assert.equal(hits.mode, 'search')
  assert.equal(hits.hits.length, 1)
  assert.equal(hits.hits[0].turn, 1)
  await assert.rejects(() => callSearch({ query: 'x', parts: ['nope'] }), /unknown content kind/u)
})

test('read tool: whole turn, narrowing, and argument validation', async () => {
  const turn = await callRead({ turn: 1 })
  assert.equal(turn.turn, 1)
  assert.equal(turn.session.events, events.length)

  const newest = await callRead({ turn: -1, parts: ['compaction'] })
  assert.equal(newest.turn, 2)
  assert.deepEqual(newest.steps.flatMap((step) => step.events.map((event) => event.type)).sort(), ['compaction/end', 'compaction/start', 'compaction/summary'])

  await assert.rejects(() => callRead({}), /turn is required/u)
  await assert.rejects(() => callRead({ turn: 99 }), /does not exist/u)
  await assert.rejects(() => callRead({ turn: 1, step: 3 }), /no events matching these filters/u)
  // A search-only parameter must not be silently dropped.
  await assert.rejects(() => callRead({ turn: 1, turn_from: 1 }), /does not take `turn_from`/u)
  await assert.rejects(() => callSearch({ query: 'widget', turn: 1 }), /does not take `turn`/u)
})

test('another session is readable only inside the same workspace', async () => {
  const foreign = { ...HEADER, id: 'session-foreign', cwd: 'D:\\elsewhere' }
  const { byName } = tools(events, { otherHeader: foreign })
  const definition = byName.get('session_history_search')
  await assert.rejects(() => definition.execute({ session_id: 'session-foreign' }, { agent }), /outside this workspace/u)

  const sibling = { ...HEADER, id: 'session-sibling', cwd: HEADER.cwd }
  const allowedTools = tools(events, { otherHeader: sibling })
  const result = JSON.parse(await allowedTools.byName.get('session_history_search').execute({ session_id: 'session-sibling' }, { agent }))
  assert.equal(result.session.id, 'session-sibling')
})

test('a tool call without an owning session fails loudly', async () => {
  const { byName } = tools()
  await assert.rejects(() => byName.get('session_history_search').execute({}, {}), /own session/u)
  await assert.rejects(() => byName.get('session_history_read').execute({ turn: 1 }, {}), /own session/u)
})

test('summarize folds the newest title', () => {
  const withTitle = [...events, ev(25, 'session/title', { title: 'Widget hunting', messageSeqs: [5] })]
  const { turns } = segment(withTitle)
  const summary = summarize(HEADER, withTitle, turns)
  assert.equal(summary.title, 'Widget hunting')
  assert.equal(summary.agentPreset, 'standard')
  assert.equal(summary.createdAt, new Date(BASE).toISOString())
})

// ── real-log replay (skipped when no log is available) ────────────────────────

/** Read a whole `.jsonl.zstd` log, including every appended frame. */
function readLog(file) {
  const buffer = fs.readFileSync(file)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  for (let index = 0; index < buffer.length;) {
    const found = buffer.indexOf(magic, index)
    if (found === -1) break
    starts.push(found)
    index = found + 4
  }
  const chunks = []
  for (let index = 0; index < starts.length; index++) {
    const from = starts[index]
    const to = index + 1 < starts.length ? starts[index + 1] : buffer.length
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(from, to)))
    } catch {
      // A frame boundary the magic search mis-split: grow until it decodes.
      for (let extra = 64; to + extra <= buffer.length; extra *= 2) {
        try {
          chunks.push(zlib.zstdDecompressSync(buffer.subarray(from, to + extra)))
          break
        } catch {}
      }
    }
  }
  return Buffer.concat(chunks).toString('utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

/** Find one real session log for the replay test. */
function findRealLog() {
  const explicit = process.env.SESSION_RECALL_TEST_LOG
  if (explicit !== undefined && fs.existsSync(explicit)) return explicit
  const home = process.env.DSH_HOME
  if (home === undefined) return undefined
  const sessions = path.join(home, 'sessions')
  if (!fs.existsSync(sessions)) return undefined
  for (const workspace of fs.readdirSync(sessions)) {
    const dir = path.join(sessions, workspace)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const entry of fs.readdirSync(dir)) {
      const candidate = path.join(dir, entry, 'session.v4.jsonl.zstd')
      if (fs.existsSync(candidate) && fs.statSync(candidate).size > 4096) return candidate
    }
  }
  return undefined
}

test('real log replay: outline, search and read agree with the stored history', { skip: findRealLog() === undefined ? 'no session log found' : false }, () => {
  const file = findRealLog()
  const all = readLog(file)
  const header = all.find((event) => event.type === 'session')
  const log = all.filter((event) => event.type !== 'session')
  const { turns, entries } = segment(log)
  assert.ok(turns.length >= 1)

  // Outline covers every turn (no window) and shows a user preview from real data.
  const outline = outlineTurns(turns)
  assert.equal(outline.rows.length, turns.length)
  assert.equal(outline.total, turns.length)
  const withUser = outline.rows.find((row) => typeof row.user === 'string' && row.user !== '')
  assert.ok(withUser !== undefined)

  // A literal search over user content finds the text it quotes back.
  const sample = withUser.user.length > 24 ? withUser.user.slice(0, 24) : withUser.user
  const hits = searchHistory(entries, {
    matcher: compileMatcher(sample),
    parts: new Set(['user']),
    limit: 5,
    snippetChars: 60,
    signal: undefined,
  }).hits
  assert.ok(hits.length >= 1, 'user text is searchable')
  assert.ok(hits.every((hit) => hit.part === 'user'))

  // Reading the turn that hit belongs to returns that user message verbatim.
  const payload = readTurn(resolveTurn(turns, hits[0].turn), {
    parts: new Set(DEFAULT_PARTS),
    maxTextChars: 200000,
    includeStream: false,
  })
  const userTexts = payload.steps
    .flatMap((step) => step.events)
    .filter((event) => event.type === 'user/message')
    .flatMap((event) => event.data.content.filter((block) => block.type === 'text').map((block) => block.text))
  assert.ok(userTexts.some((text) => text.includes(sample)), 'the turn read contains the searched text')

  // The summary is still meaningful for the caller.
  const summary = summarize(header, log, turns)
  assert.equal(summary.id, header.id)
  assert.equal(summary.events, log.length)
})

test('real log replay through the tool entries: real shapes, real filters, real output', { skip: findRealLog() === undefined ? 'no session log found' : false }, async () => {
  const all = readLog(findRealLog())
  const header = all.find((event) => event.type === 'session')
  const log = all.filter((event) => event.type !== 'session')
  const ctx = {
    tools: { register: () => () => {} },
    get: (service) => (service === 'sessionQuery'
      ? { readSession: async () => ({ session: header, inheritedEventCount: 0, events: log }) }
      : undefined),
    effect: (factory) => factory(),
  }
  const registered = []
  ctx.tools.register = (definition) => {
    registered.push(definition)
    return () => {}
  }
  apply(ctx)
  const byName = new Map(registered.map((definition) => [definition.name, definition]))
  const caller = { session: { id: header.id, header } }
  const search = async (args) => JSON.parse(await byName.get('session_history_search').execute(args, { agent: caller }))
  const read = async (args) => JSON.parse(await byName.get('session_history_read').execute(args, { agent: caller }))

  // Outline is a window over real turns.
  const outline = await search({ limit: 3 })
  assert.equal(outline.mode, 'outline')
  assert.equal(outline.session.turns, outline.turns.length >= 1 ? outline.session.turns : -1)
  assert.ok(outline.turns.length <= 3)
  if (outline.session.turns > 3) assert.deepEqual(Object.keys(outline.shown ?? {}), ['from', 'to', 'of'])

  // The first human message is searchable as `user`, and only as `user`.
  const human = log.find((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
  assert.ok(human !== undefined, 'the log has a human message')
  const humanText = human.data.content.filter((block) => block.type === 'text').map((block) => block.text).join(' ')
  const needle = humanText.replace(/\s+/gu, ' ').slice(0, 20)
  const hits = await search({ query: needle, parts: ['user'], limit: 3 })
  assert.ok(hits.hits.length >= 1)
  assert.ok(hits.hits.every((hit) => hit.part === 'user'), 'injected context never answers a human-only search')

  // Harness-injected context is reachable under its own kind.
  const injected = log.find((event) => event.type === 'user/message' && event.data?.source?.kind === 'runtime-context')
  if (injected !== undefined) {
    const injectedText = injected.data.content.filter((block) => block.type === 'text').map((block) => block.text).join(' ')
    const part = injectedText.replace(/\s+/gu, ' ').slice(0, 20)
    const injectedHits = await search({ query: part, parts: ['injected'], limit: 3 })
    assert.ok(injectedHits.hits.length >= 1)
    assert.equal(injectedHits.hits[0].part, 'injected')
    const userOnly = await search({ query: part, parts: ['user'], limit: 3 })
    assert.equal(userOnly.hits.length, 0)
  }

  // A whole turn read through the tool keeps raw payloads and counts elisions.
  const turnRead = await read({ turn: 1, parts: ['user', 'injected', 'tool_call', 'tool_result'], max_text_chars: 2000 })
  assert.equal(turnRead.turn, 1)
  assert.ok(turnRead.steps.length >= 1)
  const kinds = new Set(turnRead.steps.flatMap((step) => step.events.map((event) => event.part)))
  assert.ok(kinds.has('user'))
  assert.ok(turnRead.elided.system >= 1)
  const firstToolCall = turnRead.steps.flatMap((step) => step.events).find((event) => event.type === 'tool/call')
  assert.equal(typeof firstToolCall.data.name, 'string')
  assert.equal(typeof firstToolCall.data.arguments, 'string')

  // A search-only parameter on the read tool is reported, not silently dropped.
  await assert.rejects(() => read({ turn: 1, turn_from: 1 }), /does not take `turn_from`/u)
})
