/**
 * session-recall — two model-facing tools over the complete session log.
 *
 * WHY THIS EXISTS: context compaction keeps the model's context small by
 * replacing older turns with a summary, so a model can lose a detail it still
 * needs — an earlier instruction, its own earlier reasoning, a tool result it
 * never wrote down. The Session log is append-only and still holds every turn,
 * but nothing model-facing could reach it: the shipped `session_*` tools target
 * *other* sessions, and the query service is a Host API. These two tools close
 * that gap for the session the model is running in.
 *
 * WHAT THE MODEL GETS:
 *  - `session_history_search` — snippet hits over one session's log, restricted
 *    by content kind (user input, system input, model text, reasoning, tool
 *    calls, tool results, compaction records, bookkeeping). With no query it
 *    lists the turns, which is how a model finds out what history exists.
 *  - `session_history_read` — one whole turn as JSON, grouped by step, with
 *    every event payload the log stores.
 *
 * AUTHORITY: the caller's own session is always readable. Another session is
 * readable only when its header `cwd` equals the caller's, mirroring the
 * workspace rule the shipped session tools apply; a model can never widen this
 * by passing an id.
 *
 * DEPENDENCIES: `tools` is required; `sessionQuery` is read at call time and
 * falls back to the live session, so this row still loads in a composition
 * without a session-query backend.
 *
 * @module @local/dsh-session-recall
 */

import {
  DEFAULT_PARTS,
  PARTS,
  compileMatcher,
  outlineTurns,
  readTurn,
  resolveTurn,
  searchHistory,
  segment,
  summarize,
} from './history.js'

/** Plugin name shown by loader diagnostics. */
export const name = 'session-recall'

/** Host services this row needs before it activates. */
export const inject = ['tools']

/** Tool names; both are owned by this row. */
const SEARCH_TOOL = 'session_history_search'
const READ_TOOL = 'session_history_read'

/** Caps keep one call bounded; the spill policy still owns oversized output. */
const MAX_LIMIT = 100
const MAX_SNIPPET_CHARS = 2000
const MAX_TEXT_CHARS = 2_000_000

const PART_LIST = PARTS.join(', ')
const DEFAULT_PART_LIST = DEFAULT_PARTS.join(', ')

/** Shared `parts` parameter, identical in both tools. */
const partsParameter = {
  type: 'array',
  items: { type: 'string', enum: [...PARTS] },
  description:
    `Content kinds to include. Default: every kind except \`other\` (${DEFAULT_PART_LIST}). ` +
    '`user` is the human\'s own input; `injected` is context the harness injects into the user role ' +
    '(goal rounds, checkpoints, reminders, teammate and subagent messages, job notices); ' +
    '`system` is the system prompt and developer instructions; ' +
    "`assistant` is the model's visible text; `reasoning` is its thinking; `tool_call` and `tool_result` are " +
    'tool names, arguments and outputs; `compaction` is context-compaction records; `other` is bookkeeping ' +
    '(job, approval, goal, todo, title, mode, model-selection and request-header events). ' +
    `Valid values: ${PART_LIST}.`,
}

/** Parameters only the other tool has; a call carrying one is a mix-up worth reporting. */
const SEARCH_ONLY = ['query', 'turn_from', 'turn_to', 'regex', 'case_sensitive', 'limit', 'snippet_chars']
const READ_ONLY = ['turn', 'step', 'seq_from', 'seq_to', 'max_text_chars', 'include_stream']

/**
 * Reject parameters that belong to the sibling tool. A model that passes
 * `turn_from` to the read tool (or `turn` to the search tool) would otherwise
 * get a silently different result than it asked for.
 * @param args - model arguments.
 * @param foreign - the sibling tool's parameter names.
 * @param tool - this tool's name, for the message.
 * @throws when the call carries a foreign parameter.
 */
function rejectForeign(args, foreign, tool) {
  const carried = foreign.filter((key) => Object.hasOwn(args, key))
  if (carried.length === 0) return
  const names = carried.map((key) => `\`${key}\``).join(', ')
  throw new Error(tool === READ_TOOL
    ? `${tool} reads one turn and does not take ${names}; use \`session_history_search\` for text queries and turn ranges.`
    : `${tool} scans turns and does not take ${names}; use \`session_history_read\` to read one turn.`)
}

/** Shared `session_id` parameter. */
const sessionParameter = {
  type: 'string',
  description:
    'Session to query; omit for the session you are running in. Another session is readable only when it belongs ' +
    'to the same workspace (identical working directory).',
}

/**
 * Resolve the event log of one session, live-preferred.
 * @param ctx - the row's context, carrying the optional session-query service.
 * @param agent - the calling agent.
 * @param sessionId - the target session id.
 * @returns `{ header, events }` from one consistent observation.
 */
async function loadLog(ctx, agent, sessionId) {
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
  if (query !== undefined && query !== null && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      return { header: snapshot.session, events: snapshot.events }
    } catch (error) {
      throw new Error(`cannot read session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (sessionId !== agent.session.id) {
    throw new Error('reading another session requires the session-query service, which this composition does not mount')
  }
  if (typeof agent.session.snapshotEvents !== 'function') {
    throw new Error("this session's log is not readable in this composition")
  }
  return { header: agent.session.header, events: agent.session.snapshotEvents() }
}

/**
 * Authorize the target session: the caller's own session, or one in the same
 * workspace.
 * @param agent - the calling agent.
 * @param sessionId - the requested session id.
 * @param header - the loaded target header.
 * @throws when the target belongs to a different workspace.
 */
function authorize(agent, sessionId, header) {
  const own = agent.session
  if (sessionId === own.id) return
  const ownHeader = own.header !== null && typeof own.header === 'object' ? own.header : {}
  const target = header !== null && typeof header === 'object' ? header : {}
  const ownCwd = typeof ownHeader.cwd === 'string' ? ownHeader.cwd : undefined
  const targetCwd = typeof target.cwd === 'string' ? target.cwd : undefined
  if (ownCwd === undefined || ownCwd === '' || ownCwd !== targetCwd) {
    throw new Error(
      `session ${sessionId} is outside this workspace: its working directory (${targetCwd ?? 'unknown'}) ` +
      `differs from yours (${ownCwd ?? 'unknown'})`,
    )
  }
}

/** @param args - model arguments. @param key - parameter name. @returns the integer, or undefined. */
function optionalInteger(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Number.isInteger(value)) throw new Error(`${key} must be an integer`)
  return value
}

/** @param args - model arguments. @param key - parameter name. @returns the boolean, or false. */
function optionalBoolean(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`)
  return value
}

/** @param args - model arguments. @param key - parameter name. @returns the trimmed string, or undefined. */
function optionalString(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  const text = value.trim()
  return text === '' ? undefined : text
}

/**
 * Read the `parts` filter, rejecting unknown kinds instead of silently ignoring
 * them: a typo would otherwise look like "this content does not exist".
 * @param args - model arguments.
 * @param fallback - kinds used when the parameter is absent.
 * @returns the selected kind set.
 */
function readParts(args, fallback) {
  const value = args.parts
  if (value === undefined || value === null) return new Set(fallback)
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`parts must be a non-empty array of content kinds (${PART_LIST})`)
  }
  const selected = new Set()
  for (const part of value) {
    if (typeof part !== 'string' || !PARTS.includes(part)) {
      throw new Error(`unknown content kind ${JSON.stringify(part)}; valid kinds: ${PART_LIST}`)
    }
    selected.add(part)
  }
  return selected
}

/**
 * Enforce one integer parameter's bounds.
 * @param value - the parsed value, or undefined.
 * @param key - parameter name for the message.
 * @param fallback - value used when absent.
 * @param min - inclusive minimum.
 * @param max - inclusive maximum.
 * @returns the accepted value.
 */
function bounded(value, key, fallback, min, max) {
  if (value === undefined) return fallback
  if (value < min || value > max) throw new Error(`${key} must be between ${min} and ${max}`)
  return value
}

/**
 * `session_history_search`: find content anywhere in one session's log.
 * @param ctx - the row's context.
 * @param args - model arguments.
 * @param exec - execution context carrying the calling agent and cancellation.
 * @returns the JSON text handed back to the model.
 */
async function search(ctx, args, exec) {
  const agent = exec.agent
  if (agent === undefined || agent === null || agent.session === undefined) {
    throw new Error(`${SEARCH_TOOL} requires the calling agent's own session`)
  }
  rejectForeign(args, READ_ONLY, SEARCH_TOOL)
  const sessionId = optionalString(args, 'session_id') ?? agent.session.id
  const parts = readParts(args, DEFAULT_PARTS)
  const limit = bounded(optionalInteger(args, 'limit'), 'limit', 20, 1, MAX_LIMIT)
  const snippetChars = bounded(optionalInteger(args, 'snippet_chars'), 'snippet_chars', 160, 20, MAX_SNIPPET_CHARS)
  const turnFrom = optionalInteger(args, 'turn_from')
  const turnTo = optionalInteger(args, 'turn_to')
  if (turnFrom !== undefined && turnTo !== undefined && turnFrom > turnTo) {
    throw new Error('turn_from must be less than or equal to turn_to')
  }

  const { header, events } = await loadLog(ctx, agent, sessionId)
  authorize(agent, sessionId, header)
  const { turns, entries } = segment(events)
  const session = summarize(header, events, turns)
  const query = optionalString(args, 'query')

  if (query === undefined) {
    const outline = outlineTurns(turns, { limit, from: turnFrom, to: turnTo })
    const partial = outline.rows.length < outline.total
    return JSON.stringify({
      session,
      mode: 'outline',
      ...(partial ? { shown: { from: outline.shownFrom, to: outline.shownTo, of: outline.total } } : {}),
      turns: outline.rows,
      hint: partial
        ? `No \`query\` was given, so this lists turns. Showing ${outline.rows.length} of ${outline.total} turns; ` +
          'pass turn_from/turn_to for another window, raise limit, or pass `query` to find content anywhere.'
        : 'No `query` was given, so this lists turns. Pass `query` to find content, then `session_history_read` ' +
          'with one `turn` to read it in full.',
    }, null, 2)
  }

  const matcher = compileMatcher(query, {
    regex: optionalBoolean(args, 'regex'),
    caseSensitive: optionalBoolean(args, 'case_sensitive'),
  })
  const result = searchHistory(entries, {
    matcher,
    parts,
    turnFrom,
    turnTo,
    limit,
    snippetChars,
    signal: exec.signal,
  })

  const hint = result.more
    ? `Stopped at the ${limit}-hit limit; narrow with turn_from/turn_to or parts, or raise limit (max ${MAX_LIMIT}).`
    : result.hits.length === 0
      ? 'No match. Try fewer words, another kind via `parts`, or omit `query` to list the turns.'
      : 'Read a hit in full with `session_history_read` and its `turn` (add `seq_from`/`seq_to` to narrow).'

  return JSON.stringify({
    session,
    mode: 'search',
    query,
    parts: [...parts],
    scanned: result.scanned,
    hits: result.hits,
    ...(result.more ? { more: true } : {}),
    hint,
  }, null, 2)
}

/**
 * `session_history_read`: one turn's complete content as JSON.
 * @param ctx - the row's context.
 * @param args - model arguments.
 * @param exec - execution context carrying the calling agent and cancellation.
 * @returns the JSON text handed back to the model.
 */
async function read(ctx, args, exec) {
  const agent = exec.agent
  if (agent === undefined || agent === null || agent.session === undefined) {
    throw new Error(`${READ_TOOL} requires the calling agent's own session`)
  }
  rejectForeign(args, SEARCH_ONLY, READ_TOOL)
  const sessionId = optionalString(args, 'session_id') ?? agent.session.id
  const turnNumber = optionalInteger(args, 'turn')
  if (turnNumber === undefined) throw new Error('turn is required (use session_history_search without `query` to list turns)')
  const parts = readParts(args, DEFAULT_PARTS)
  const step = optionalInteger(args, 'step')
  const seqFrom = optionalInteger(args, 'seq_from')
  const seqTo = optionalInteger(args, 'seq_to')
  if (seqFrom !== undefined && seqTo !== undefined && seqFrom > seqTo) {
    throw new Error('seq_from must be less than or equal to seq_to')
  }

  const { header, events } = await loadLog(ctx, agent, sessionId)
  authorize(agent, sessionId, header)
  const { turns } = segment(events)
  const session = summarize(header, events, turns)
  const turn = resolveTurn(turns, turnNumber)
  if (turn.entries.length === 0) throw new Error(`turn ${turn.turn} has no payload events`)

  const payload = readTurn(turn, {
    parts,
    step,
    seqFrom,
    seqTo,
    maxTextChars: bounded(optionalInteger(args, 'max_text_chars'), 'max_text_chars', 20000, 200, MAX_TEXT_CHARS),
    includeStream: optionalBoolean(args, 'include_stream'),
  })
  if (payload.steps.length === 0) {
    throw new Error(
      `turn ${turn.turn} has no events matching these filters (parts: ${[...parts].join(', ')}` +
      `${step === undefined ? '' : `, step: ${step}`}${seqFrom === undefined && seqTo === undefined ? '' : `, seq ${seqFrom ?? 0}..${seqTo ?? 'end'}`})`,
    )
  }

  return JSON.stringify({
    session,
    parts: [...parts],
    ...payload,
  }, null, 2)
}

/** Tool definition for {@link search}. */
const searchTool = {
  name: SEARCH_TOOL,
  description:
    "Search this session's complete event log and return matching snippets with their turn, step and event seq. " +
    'The log keeps every turn, including turns that context compaction replaced with a summary in the current context, ' +
    'so use it to recover an earlier user instruction, your own earlier reasoning, a tool call or a tool result. ' +
    'Restrict content kinds with `parts` (for example only `user`, or only `tool_result`). ' +
    "Omit `query` to list the session's turns instead. Read a hit in full with `session_history_read`.",
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Literal text to find, case-insensitive by default. Words are matched in order with any whitespace between ' +
          'them, so a phrase still matches across a line break. Omit to list the turns.',
      },
      parts: partsParameter,
      turn_from: { type: 'integer', description: 'Search only turns at or after this number.' },
      turn_to: { type: 'integer', description: 'Search only turns at or before this number.' },
      regex: { type: 'boolean', description: 'Treat `query` as a JavaScript regular expression instead of literal text.' },
      case_sensitive: { type: 'boolean', description: 'Match case exactly. Default false.' },
      limit: {
        type: 'integer',
        description:
          `Maximum hits to return, 1..${MAX_LIMIT}. Default 20. In outline mode (no \`query\`) it caps how many ` +
          'turn rows are returned, starting from the newest turn unless `turn_from` is given.',
      },
      snippet_chars: {
        type: 'integer',
        description: `Context characters kept on each side of a match, 20..${MAX_SNIPPET_CHARS}. Default 160.`,
      },
      session_id: sessionParameter,
    },
  },
  output: {
    schema: { type: 'string', description: 'One JSON document: the session summary plus either the turn outline or the search hits.' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  isConcurrencySafe: () => true,
}

/** Tool definition for {@link read}. */
const readTool = {
  name: READ_TOOL,
  description:
    "Read one turn of this session's event log as JSON, grouped by step: user input, system prompt, injected context, " +
    "the model's text, its reasoning, tool calls with their arguments, tool results, and context-compaction records — " +
    'The raw history, including content that compaction removed from the current context. ' +
    'Find the turn number with `session_history_search` (no `query` lists every turn). ' +
    'An assistant event carries both visible text and reasoning, so either kind selects it. ' +
    'Text values longer than `max_text_chars` are cut with an explicit marker, and every kind left out by `parts` is ' +
    'counted in the result, so nothing disappears silently.',
  parameters: {
    type: 'object',
    required: ['turn'],
    properties: {
      turn: {
        type: 'integer',
        description:
          'Turn number to read. Negative counts back from the newest turn (-1 is the newest); 0 is the session ' +
          'preamble logged before the first turn.',
      },
      parts: partsParameter,
      step: { type: 'integer', description: 'Only this step inside the turn.' },
      seq_from: { type: 'integer', description: 'Only events at or after this seq (search hits report seq).' },
      seq_to: { type: 'integer', description: 'Only events at or before this seq.' },
      max_text_chars: {
        type: 'integer',
        description: 'Longest single text value kept verbatim, 200..2000000. Default 20000; longer values carry a truncation marker.',
      },
      include_stream: {
        type: 'boolean',
        description: 'Keep the assistant token stream, whose deltas re-encode the same text. Default false.',
      },
      session_id: sessionParameter,
    },
  },
  output: {
    schema: { type: 'string', description: "One JSON document: the session summary, the turn's steps, and every selected event payload." },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  isConcurrencySafe: () => true,
}

/**
 * Build the two tool definitions bound to one row context.
 * @param ctx - host context the bundle row is mounted in.
 * @returns the search and read definitions, each already bound to `ctx`.
 */
function definitions(ctx) {
  return [
    { ...searchTool, execute: (args, exec) => search(ctx, args ?? {}, exec) },
    { ...readTool, execute: (args, exec) => read(ctx, args ?? {}, exec) },
  ]
}

/**
 * Register both tools on the Host tool registry.
 * @param ctx - host context the bundle row is mounted in.
 */
export function apply(ctx) {
  const tools = ctx.tools
  if (tools === undefined || tools === null) throw new Error('session-recall: the tools service is not mounted')
  for (const definition of definitions(ctx)) {
    ctx.effect(() => tools.register(definition), `session-recall: ${definition.name}`)
  }
}
