/**
 * Pure projections over one DSH session event log.
 *
 * The Host keeps the complete append-only log, while context compaction only
 * appends `compaction/*` records and replaces surface nodes: the original
 * turns stay in the log. These functions turn that log into the two things a
 * model needs after a compaction dropped content it still cares about:
 *
 *  - searchable units, one per content kind (user input, system input, model
 *    text, model reasoning, tool calls, tool results, compaction records), so
 *    a query can be restricted to, say, only the human's messages;
 *  - one complete turn as JSON-ready data, grouped by step, with every event's
 *    payload preserved.
 *
 * Nothing here touches a Service: the caller passes the event array returned by
 * `ctx.sessionQuery.readSession()`, which keeps this module testable without a
 * running Harness.
 *
 * @module @local/dsh-session-recall/history
 */

/** Content kinds a caller may select. `other` is bookkeeping (jobs, approvals, titles, request headers). */
export const PARTS = [
  'user',
  'injected',
  'system',
  'assistant',
  'reasoning',
  'tool_call',
  'tool_result',
  'compaction',
  'other',
]

/** Every kind except `other`, which is bookkeeping noise for a text search. */
export const DEFAULT_PARTS = PARTS.filter((part) => part !== 'other')

/** Events that only structure the log; their meaning is carried by the grouping, not by a payload. */
const STRUCTURAL = new Set(['session/end-seed'])

/**
 * The source kinds a `user/message` carries when the harness, not the human,
 * authored it: goal rounds, context checkpoints, runtime/time/skill context,
 * teammate or subagent messages, job notices, loop guards.
 */
const HUMAN_SOURCE = 'user'

/**
 * Map one event onto the content kind it belongs to.
 *
 * `user/message` splits on its `source.kind`: the human's own turns are
 * `user`, while everything the harness injects into the user role (goal rounds,
 * checkpoints, reminders, teammate messages) is `injected`. Missing source
 * metadata counts as human input, so an admitted prompt is never misfiled as
 * injected context.
 *
 * @param event - a session event.
 * @returns one of {@link PARTS}.
 */
export function eventPart(event) {
  const type = event.type
  switch (type) {
    case 'user/message': {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
      const kind = source.kind
      return kind === undefined || kind === HUMAN_SOURCE ? 'user' : 'injected'
    }
    case 'assistant/message':
      return 'assistant'
    case 'system/message':
    case 'developer/message':
      return 'system'
    case 'tool/call':
      return 'tool_call'
    case 'tool/result':
      return 'tool_result'
    default:
      return type.startsWith('compaction/') ? 'compaction' : 'other'
  }
}

/**
 * Collect the text blocks of one content array.
 * @param content - a message `content` value of unknown shape.
 * @returns the text of every text block, in order.
 */
function textBlocks(content) {
  if (typeof content === 'string') return content === '' ? [] : [content]
  if (!Array.isArray(content)) return []
  const texts = []
  for (const block of content) {
    if (typeof block === 'string') {
      if (block !== '') texts.push(block)
      continue
    }
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      texts.push(block.text)
    }
  }
  return texts
}

/**
 * Split one event into searchable units.
 *
 * An assistant message yields up to two kinds of unit (visible text and
 * reasoning), so a caller that selected only `reasoning` still finds the
 * thinking inside an assistant event. Tool calls are read from `tool/call`
 * events, never from the duplicated `tool-call` blocks of an assistant
 * message, so one call produces exactly one hit.
 *
 * @param event - one session event.
 * @param part - the event's base kind; defaults to {@link eventPart}.
 * @returns the units with their own `part`, display `label`, and optional `tool`.
 */
export function eventUnits(event, part = eventPart(event)) {
  const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
  const units = []
  const push = (text, label, override) => {
    if (typeof text !== 'string' || text === '') return
    units.push({ part: override?.part ?? part, text, label, ...(override?.tool === undefined ? {} : { tool: override.tool }) })
  }

  switch (event.type) {
    case 'user/message': {
      const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
      const label = part === 'injected' && typeof source.kind === 'string' ? `injected context: ${source.kind}` : 'user message'
      for (const text of textBlocks(data.content)) push(text, label)
      break
    }
    case 'assistant/message': {
      const content = data.message !== null && typeof data.message === 'object' ? data.message.content : undefined
      for (const block of Array.isArray(content) ? content : []) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text') push(typeof block.text === 'string' ? block.text : '', 'assistant text')
        else if (block.type === 'reasoning') push(typeof block.text === 'string' ? block.text : '', 'model reasoning', { part: 'reasoning' })
      }
      break
    }
    case 'system/message':
    case 'developer/message': {
      const message = data.message !== null && typeof data.message === 'object' ? data.message : undefined
      const content = message === undefined ? data.content : message.content
      const label = event.type === 'system/message' ? 'system prompt' : 'developer instructions'
      for (const text of textBlocks(content)) push(text, label)
      break
    }
    case 'tool/call': {
      const name = typeof data.name === 'string' ? data.name : 'tool'
      const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
      push(`${name} ${args}`.trim(), `tool call: ${name}`, { tool: name })
      break
    }
    case 'tool/result': {
      const message = data.message !== null && typeof data.message === 'object' ? data.message : undefined
      const content = message === undefined ? data.content : message.content
      const failed = message !== undefined && message.isError === true
      const name = message !== undefined && typeof message.name === 'string' ? message.name : undefined
      for (const text of textBlocks(content)) push(text, failed ? 'tool result (error)' : 'tool result', name === undefined ? {} : { tool: name })
      break
    }
    case 'compaction/summary': {
      for (const text of textBlocks(data.summary)) push(text, 'compaction summary')
      break
    }
    default: {
      push(JSON.stringify(data), `event: ${event.type}`)
    }
  }
  return units
}

/**
 * Walk a log once, attributing every payload event to its turn and step.
 *
 * Turn numbers come from `turn/start` when present and from the walking state
 * otherwise, so events the harness appends outside a turn boundary (job
 * settlements, late compaction ends) stay attached to the turn that was open.
 * Events logged before the first `turn/start` form turn 0, the session
 * preamble that carries permission, sandbox, preset, and preselected history.
 *
 * @param events - the complete log, ascending by `seq`.
 * @returns `{ turns, entries }`: per-turn grouping and the flat entry list.
 */
export function segment(events) {
  const turns = []
  const entries = []
  let current = null
  let step = null

  for (const event of events) {
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    switch (event.type) {
      case 'turn/start': {
        const turn = Number.isInteger(data.turn) ? data.turn : turns.length + 1
        current = { turn, startedAt: event.time, endedAt: null, steps: 0, entries: [] }
        turns.push(current)
        step = null
        continue
      }
      case 'turn/end': {
        if (current !== null && current.endedAt === null) current.endedAt = event.time
        continue
      }
      case 'step/start': {
        if (current !== null) current.steps += 1
        if (Number.isInteger(data.step)) step = data.step
        continue
      }
      case 'step/end':
        continue
      default:
        break
    }
    if (STRUCTURAL.has(event.type)) continue
    if (current === null) {
      // Preamble before the first turn: keep it addressable as turn 0.
      current = { turn: 0, startedAt: event.time, endedAt: null, steps: 0, entries: [] }
      turns.push(current)
      step = null
    }
    if (Number.isInteger(data.step)) step = data.step
    const entry = { event, turn: current.turn, step, part: eventPart(event) }
    current.entries.push(entry)
    entries.push(entry)
  }

  return { turns, entries }
}

/** @param events - the log. @returns the most recent folded session title, if any. */
export function sessionTitle(events) {
  let title
  for (const event of events) {
    if (event.type === 'session/title' && event.data !== null && typeof event.data === 'object' && typeof event.data.title === 'string') {
      title = event.data.title
    }
  }
  return title
}

/** @param time - epoch milliseconds. @returns timezone-qualified ISO 8601, or null. */
export function isoTime(time) {
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

/**
 * Describe the session a result belongs to.
 * @param header - the session header from the log snapshot.
 * @param events - the complete log.
 * @param turns - the segmented turns.
 * @returns a small JSON-ready summary.
 */
export function summarize(header, events, turns) {
  const safe = header !== null && typeof header === 'object' ? header : {}
  return {
    id: typeof safe.id === 'string' ? safe.id : null,
    title: sessionTitle(events) ?? null,
    cwd: typeof safe.cwd === 'string' ? safe.cwd : null,
    createdAt: isoTime(safe.createdAt),
    agentPreset: typeof safe.agentPreset === 'string' ? safe.agentPreset : null,
    events: events.length,
    turns: turns.length,
  }
}

/**
 * Build the matcher for one query.
 *
 * A literal query splits on whitespace and lets any run of whitespace stand in
 * between its tokens, so a phrase still matches across a line break inside a
 * message; the match indices stay valid for the original text. `regex` hands
 * the pattern through unchanged.
 *
 * @param query - the model's query text.
 * @param options - `regex` and `caseSensitive` switches.
 * @returns a global RegExp whose `lastIndex` the caller resets per unit.
 */
export function compileMatcher(query, options = {}) {
  if (typeof query !== 'string' || query.trim() === '') throw new Error('query must contain non-whitespace text')
  if (query.length > 500) throw new Error('query must be at most 500 characters; narrow it instead of passing a whole paragraph')
  const source = options.regex === true
    ? query
    : query.trim().split(/\s+/u).map(escapeRegExp).join('\\s+')
  try {
    return new RegExp(source, options.caseSensitive === true ? 'g' : 'gi')
  } catch (error) {
    throw new Error(`invalid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** @param text - literal text. @returns the text with RegExp metacharacters escaped. */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Trim one match into a one-line snippet with a little surrounding context.
 * @param text - the full unit text.
 * @param index - match start offset inside `text`.
 * @param length - match length.
 * @param width - characters of context kept on each side.
 * @returns the snippet string.
 */
function snippet(text, index, length, width) {
  const start = Math.max(0, index - width)
  const end = Math.min(text.length, index + length + width)
  const body = text.slice(start, end).replace(/\s+/gu, ' ')
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

/**
 * Search the selected content kinds of one log.
 *
 * Iteration is chronological, so the oldest matching turn comes first — the
 * usual target when compaction dropped early history. Scanning stops as soon as
 * `limit` hits exist, so a broad query stays cheap on a very long session; the
 * returned `more` flag then says the log was not exhausted.
 *
 * @param entries - the flat entries from {@link segment}.
 * @param options - `matcher`, `parts`, turn bounds, `limit`, `snippetChars`, `signal`.
 * @returns `{ hits, scanned, more }`.
 */
export function searchHistory(entries, options) {
  const { matcher, parts, turnFrom, turnTo, limit, snippetChars, signal } = options
  const hits = []
  let scanned = 0
  let more = false
  let sinceAbortCheck = 0

  for (const entry of entries) {
    if (typeof turnFrom === 'number' && entry.turn < turnFrom) continue
    if (typeof turnTo === 'number' && entry.turn > turnTo) continue
    // Only an assistant event can contribute a second kind (`reasoning`).
    const eligible = parts.has(entry.part) || (entry.part === 'assistant' && parts.has('reasoning'))
    if (!eligible) continue
    scanned += 1
    sinceAbortCheck += 1
    if (sinceAbortCheck >= 256) {
      sinceAbortCheck = 0
      if (signal !== undefined) signal.throwIfAborted()
    }
    for (const unit of eventUnits(entry.event, entry.part)) {
      if (!parts.has(unit.part)) continue
      matcher.lastIndex = 0
      let found = 0
      let match
      while ((match = matcher.exec(unit.text)) !== null) {
        if (match[0].length === 0) {
          matcher.lastIndex += 1
          continue
        }
        hits.push({
          turn: entry.turn,
          step: entry.step,
          seq: entry.event.seq,
          time: isoTime(entry.event.time),
          event: entry.event.type,
          part: unit.part,
          ...(unit.tool === undefined ? {} : { tool: unit.tool }),
          label: unit.label,
          offset: match.index,
          snippet: snippet(unit.text, match.index, match[0].length, snippetChars),
        })
        found += 1
        // One unit repeating the same phrase is one place in the log, not N results.
        if (found >= 4) break
        if (hits.length >= limit) break
      }
      if (hits.length >= limit) {
        more = true
        break
      }
    }
    if (hits.length >= limit) break
  }

  return { hits, scanned, more }
}

/**
 * Summarize turns so a model can see what history exists before searching.
 *
 * A long session has hundreds of turns, so the outline is a window, not a dump:
 * the caller passes the window bounds and size, and the result reports which
 * turns it covers out of the total, so an unshown turn is reachable by asking
 * for its range rather than silently missing.
 *
 * @param turns - the segmented turns.
 * @param options - `limit` rows, and inclusive `from`/`to` turn bounds.
 * @returns `{ rows, total, shownFrom, shownTo }`.
 */
export function outlineTurns(turns, options = {}) {
  const { limit = turns.length, from, to } = options
  const bounded = turns.filter((turn) => (from === undefined || turn.turn >= from) && (to === undefined || turn.turn <= to))
  const rows = bounded.slice(from === undefined ? Math.max(0, bounded.length - limit) : 0, from === undefined ? bounded.length : limit)
  return {
    total: turns.length,
    shownFrom: rows[0]?.turn ?? null,
    shownTo: rows[rows.length - 1]?.turn ?? null,
    rows: rows.map((turn) => {
      const tools = []
      let user
      let assistant
      for (const entry of turn.entries) {
        if (entry.event.type === 'user/message' && user === undefined) {
          user = preview(firstText(entry.event))
        }
        if (entry.event.type === 'assistant/message' && assistant === undefined) {
          assistant = preview(firstAssistantText(entry.event))
        }
        if (entry.event.type === 'tool/call' && entry.event.data !== null && typeof entry.event.data === 'object') {
          const name = entry.event.data.name
          if (typeof name === 'string' && !tools.includes(name) && tools.length < 8) tools.push(name)
        }
      }
      return {
        turn: turn.turn,
        at: isoTime(turn.startedAt),
        steps: turn.steps,
        events: turn.entries.length,
        user: user ?? null,
        assistant: assistant ?? null,
        tools,
      }
    }),
  }
}

/** @param value - arbitrary string. @returns at most 160 characters, whitespace collapsed. */
function preview(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const text = value.replace(/\s+/gu, ' ').trim()
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

/** @param event - one event. @returns the first user text block, if any. */
function firstText(event) {
  const data = event.data
  if (data === null || typeof data !== 'object') return undefined
  return textBlocks(data.content)[0]
}

/** @param event - one assistant message event. @returns the first visible text block, if any. */
function firstAssistantText(event) {
  const data = event.data
  if (data === null || typeof data !== 'object') return undefined
  const message = data.message
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return undefined
  for (const block of message.content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text !== '') return block.text
  }
  return undefined
}

/**
 * Whether a read of the selected kinds includes one entry.
 * An assistant event carries both visible text and reasoning, so either kind
 * selects it.
 * @param part - the entry's base kind.
 * @param parts - the selected kinds.
 * @returns whether the entry belongs to the read.
 */
function readsPart(part, parts) {
  if (parts.has(part)) return true
  return part === 'assistant' && parts.has('reasoning')
}

/**
 * Replace over-long strings with a head plus an explicit truncation marker,
 * leaving the rest of the value untouched. Data is deep-frozen Host state, so a
 * copy is built instead of mutated.
 * @param value - the JSON-ready value to clip.
 * @param max - maximum characters kept per string.
 * @param state - accumulates the truncation count.
 * @returns the clipped copy.
 */
function clip(value, max, state) {
  if (typeof value === 'string') {
    if (value.length <= max) return value
    state.truncated += 1
    return `${value.slice(0, max)}\n…[truncated ${value.length - max} of ${value.length} chars; raise max_text_chars to keep more]`
  }
  if (Array.isArray(value)) return value.map((item) => clip(item, max, state))
  if (value !== null && typeof value === 'object') {
    const copy = {}
    for (const [key, item] of Object.entries(value)) copy[key] = clip(item, max, state)
    return copy
  }
  return value
}

/**
 * Resolve a model-supplied turn number against the session's turns.
 * @param turns - the segmented turns.
 * @param requested - the requested turn; negative counts back from the end.
 * @returns the matching segment.
 * @throws when the number addresses no turn.
 */
export function resolveTurn(turns, requested) {
  if (!Number.isInteger(requested)) throw new Error('turn must be an integer')
  const index = requested < 0 ? turns.length + requested : turns.findIndex((turn) => turn.turn === requested)
  const turn = turns[index]
  if (turn === undefined) {
    const available = turns.length === 0 ? 'none' : `0..${turns[turns.length - 1].turn}`
    throw new Error(`turn ${requested} does not exist; available turns: ${available}`)
  }
  return turn
}

/**
 * Read one turn as JSON-ready data.
 *
 * Event payloads are returned as the log stores them, minus the assistant
 * token stream (pure re-encoding of the same text, opt-in via `includeStream`)
 * and minus strings longer than `maxTextChars`, which carry an explicit marker.
 * Turn and step boundaries are represented by the returned structure, and the
 * `elided` counts record what the kind filter left out so nothing disappears
 * silently.
 *
 * @param segmentTurn - one turn from {@link segment}.
 * @param options - kinds, step, seq bounds, text cap, stream switch.
 * @returns the turn payload plus counts and omission notes.
 */
export function readTurn(segmentTurn, options) {
  const { parts, step, seqFrom, seqTo, maxTextChars, includeStream } = options
  const selected = []
  const elided = {}
  let filtered = 0
  for (const entry of segmentTurn.entries) {
    if (!readsPart(entry.part, parts)) {
      elided[entry.part] = (elided[entry.part] ?? 0) + 1
      continue
    }
    const wanted = (step === undefined || entry.step === step)
      && (seqFrom === undefined || entry.event.seq >= seqFrom)
      && (seqTo === undefined || entry.event.seq <= seqTo)
    if (wanted) selected.push(entry)
    else filtered += 1
  }

  // `tool/result` carries only the call id; join the name the model asked for, for readability.
  const toolNames = new Map()
  for (const entry of segmentTurn.entries) {
    const data = entry.event.data
    if (entry.event.type === 'tool/call' && data !== null && typeof data === 'object' && typeof data.callId === 'string' && typeof data.name === 'string') {
      toolNames.set(data.callId, data.name)
    }
  }

  const clipped = { truncated: 0 }
  const groups = new Map()
  const counts = {}
  let omittedStream = false

  for (const entry of selected) {
    const event = entry.event
    const part = entry.part
    counts[part] = (counts[part] ?? 0) + 1
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    let payload = data
    if (event.type === 'assistant/message' && !includeStream && Object.hasOwn(data, 'stream')) {
      const { stream: _stream, ...rest } = data
      payload = rest
      omittedStream = true
    }
    const record = {
      seq: event.seq,
      time: isoTime(event.time),
      type: event.type,
      part,
    }
    if (event.type === 'tool/call' && typeof data.name === 'string') record.tool = data.name
    if (event.type === 'tool/result') {
      const callId = data.message !== null && typeof data.message === 'object' ? data.message.toolCallId : undefined
      const name = typeof callId === 'string' ? toolNames.get(callId) : undefined
      if (name !== undefined) record.tool = name
    }
    record.data = clip(payload, maxTextChars, clipped)
    const key = entry.step === null ? 'none' : entry.step
    let group = groups.get(key)
    if (group === undefined) {
      group = { step: entry.step, events: [] }
      groups.set(key, group)
    }
    group.events.push(record)
  }

  const omitted = []
  if (omittedStream) omitted.push('assistant/message.stream (token-level deltas that re-encode the same text; pass include_stream=true)')

  return {
    turn: segmentTurn.turn,
    startedAt: isoTime(segmentTurn.startedAt),
    endedAt: segmentTurn.endedAt === null ? null : isoTime(segmentTurn.endedAt),
    steps: [...groups.values()],
    counts,
    ...(Object.keys(elided).length === 0 ? {} : { elided }),
    ...(filtered === 0 ? {} : { filteredByStepOrSeq: filtered }),
    ...(clipped.truncated === 0 ? {} : { truncatedStrings: clipped.truncated }),
    ...(omitted.length === 0 ? {} : { omitted }),
  }
}
