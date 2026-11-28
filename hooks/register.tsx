import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Branch, Check } from '../types'
import {
  type Listing,
  type Project,
  confirmLabel,
  ageMs,
  ageText,
  confirmQuestion,
  costSoFar,
  describe,
  moneyText,
  parseBranches,
  parseProjects,
  resultText,
  shortError,
  statusText,
  summarize,
  summaryLine,
} from './branches'

const PLUGIN = 'supabase-branching-status'
const check = atom({ plugin: 'supabase-branching-status', key: 'check' } as const, { kind: 'checking' } as Check)
const deleting = atom({ plugin: 'supabase-branching-status', key: 'deleting' } as const, [] as string[])
const isOpen = atom({ plugin: 'supabase-branching-status', key: 'isOpen' } as const, false)

// The Supabase connector, with the session's own sign-in: no CLI, so no macOS keychain prompt.
const SERVER = 'plugin:supabase:supabase'
const EVERY_MS = 60_000
// Sessions share one result in the store: a check younger than this is reused instead of asking Supabase again.
const SHARED_FOR_MS = 55_000
// After a failed check (connector down, signed out, offline) nobody asks again for this long, unless /branching refresh.
const BACKOFF_MS = 3 * 60_000
// One session polls for all: the holder renews this lease each check; another session takes over once it lapses.
const LEASE_MS = 3 * EVERY_MS
const PROJECTS_FOR_MS = 10 * 60_000
const CALL_TIMEOUT_MS = 20_000
const PARALLEL = 4
// The branch price changes rarely: asked once a day. Used when the connector can't say.
const RATE_FOR_MS = 24 * 3_600_000
const FALLBACK_RATE = 0.01344

type Stored<T> = { at: number; value: T }

// One connector call: its text, or a thrown error naming why (server error, timeout, not connected).
async function call($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<string> {
  const stop = new AbortController()
  const timeout = $.clock.sleep(CALL_TIMEOUT_MS, { signal: stop.signal }).then(
    () => {
      throw new Error(`Supabase connector did not answer ${tool} within ${CALL_TIMEOUT_MS / 1000}s`)
    },
    () => new Promise<never>(() => {}),
  )
  const result = await Promise.race([$.mcp.call(SERVER, tool, args), timeout]).finally(() => stop.abort())
  const { text, isError } = resultText(result)
  if (isError) throw new Error(shortError(text))
  return text
}

async function listProjects($: EngineInterface, force: boolean, now: number): Promise<Project[]> {
  const stored = (await $.store.get('projects')) as Stored<Project[]> | undefined
  if (!force && stored && now - stored.at < PROJECTS_FOR_MS) return stored.value
  const projects = parseProjects(await call($, 'list_projects', {}))
  await $.store.set('projects', { at: now, value: projects })
  return projects
}

async function listBranches($: EngineInterface, project: Project): Promise<Listing> {
  try {
    return { project, branches: parseBranches(await call($, 'list_branches', { project_id: project.ref }), project) }
  } catch (err) {
    return { project, error: err instanceof Error ? err.message : String(err) }
  }
}

// The organization's hourly branch price in USD, from the connector's get_cost; the Pro price when it can't say.
async function rateFor($: EngineInterface, org: string | undefined, now: number): Promise<number> {
  if (!org) return FALLBACK_RATE
  const stored = (await $.store.get('rate')) as (Stored<number> & { org: string }) | undefined
  if (stored && stored.org === org && now - stored.at < RATE_FOR_MS) return stored.value
  try {
    const amount = Number((JSON.parse(await call($, 'get_cost', { type: 'branch', organization_id: org })) as { amount?: unknown }).amount)
    if (!Number.isFinite(amount) || amount <= 0) return FALLBACK_RATE
    await $.store.set('rate', { at: now, value: amount, org })
    return amount
  } catch {
    return FALLBACK_RATE
  }
}

async function pool<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  const worker = async () => {
    while (i < items.length) {
      const at = i++
      out[at] = await fn(items[at] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker))
  return out
}

// Reset by each reload, as the module's own variables are; the result itself is in $.state and $.store.
let shown: string | undefined
let known = new Set<string>()
let inFlight: Promise<void> | undefined

async function apply($: EngineInterface, next: Check) {
  await update($, check, () => next)
  // The chip in the hint line under the chat box is the status; a status-bar entry left by v0.1-v0.3 is cleared once.
  if (shown !== '') $.ui.status((shown = '') || undefined)
  if (next.kind === 'on') {
    const fresh = next.branches.filter(b => !known.has(b.id))
    // A branch this session has not seen yet, the ones already running at session start included: a reminder.
    if (fresh.length) $.ui.toast(`Supabase branch running: ${describe(fresh)}`)
    known = new Set(next.branches.map(b => b.id))
  } else if (next.kind === 'none') {
    known = new Set()
  }
}

async function checkNow($: EngineInterface, force: boolean): Promise<void> {
  const now = await $.clock.now()
  if (!force) {
    const shared = (await $.store.get('last')) as Stored<Check> | undefined
    const freshFor = shared?.value.kind === 'unknown' ? BACKOFF_MS : SHARED_FOR_MS
    if (shared && now - shared.at < freshFor) return apply($, shared.value)
    const me = await $.session.id()
    const lease = (await $.store.get('lease')) as { session: string; until: number } | undefined
    if (lease && lease.session !== me && lease.until > now) {
      if (shared) await apply($, shared.value)
      return
    }
    await $.store.set('lease', { session: me, until: now + LEASE_MS })
  }
  let result: Check
  try {
    const projects = await listProjects($, force, now)
    // One project alone first: if the connector can't answer (down, signed out, offline), stop there.
    const [first, ...rest] = projects
    const head = first ? [await listBranches($, first)] : []
    const failed = head.find((l): l is Extract<Listing, { error: string }> => 'error' in l)
    result = failed
      ? { kind: 'unknown', at: now, reason: `${failed.project.name}: ${failed.error}` }
      : summarize([...head, ...(await pool(rest, PARALLEL, p => listBranches($, p)))], now)
    if (result.kind === 'on') {
      const firstRef = result.branches[0]?.projectRef
      const org = projects.find(p => p.ref === firstRef)?.org
      result = { ...result, ratePerHour: await rateFor($, org, now) }
    }
  } catch (err) {
    result = { kind: 'unknown', at: now, reason: err instanceof Error ? err.message : String(err) }
  }
  await $.store.set('last', { at: now, value: result })
  await apply($, result)
}

function refresh($: EngineInterface, force = false): Promise<void> {
  if (!inFlight) {
    inFlight = checkNow($, force)
      .catch(err => $.ui.log(`${PLUGIN}: check failed: ${err instanceof Error ? err.message : String(err)}`, { to: 'debug' }))
      .finally(() => (inFlight = undefined))
  }
  return inFlight
}

// Asks first, naming each branch and project; deletes only on the exact confirm label.
async function turnOff($: EngineInterface, branches: readonly Branch[]): Promise<string> {
  const targets = branches.filter(b => b.id && b.projectRef)
  if (!targets.length) return 'No branch to turn off.'
  const yes = confirmLabel(targets)
  let answer: string
  try {
    answer = await $.ui.ask(confirmQuestion(targets), { options: [yes, 'Cancel'], header: 'Supabase' })
  } catch {
    return 'Nothing deleted.'
  }
  if (answer !== yes) {
    $.ui.toast('Nothing deleted.')
    return 'Nothing deleted.'
  }

  await update($, deleting, ids => [...ids, ...targets.map(b => b.id)])
  const done: string[] = []
  const failed: string[] = []
  for (const b of targets) {
    try {
      await call($, 'delete_branch', { branch_id: b.id })
      done.push(`${b.name} on ${b.project}`)
    } catch (err) {
      failed.push(`${b.name} on ${b.project}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  await update($, deleting, ids => ids.filter(id => !targets.some(b => b.id === id)))

  const text = [done.length ? `Deleted ${done.join('; ')}.` : '', failed.length ? `Could not delete ${failed.join('; ')}.` : '']
    .filter(Boolean)
    .join(' ')
  $.ui.toast(text, { timeoutMs: 8000 })
  await refresh($, true)
  return text
}

// The time a result's age and cost are read at: when it was made, refreshed by each minute's check.
function now(c: Extract<Check, { kind: 'on' }>): number {
  return c.at
}

// ", up 1h 05m, $0.01 so far" for /branching
function branchFacts(b: Branch, now: number, rate: number | undefined): string {
  const ms = ageMs(b, now)
  const cost = costSoFar(b, now, rate)
  return [ms === undefined ? '' : `, up ${ageText(ms)}`, cost === undefined ? '' : `, ${moneyText(cost)} so far`].join('')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'branching',
      description: 'Supabase branching status; `refresh` checks now, `off` deletes the running branches (asks first)',
      argumentHint: '[refresh|off]',
      immediate: true,
    })
    const shared = (await $.store.get('last')) as Stored<Check> | undefined
    if (shared) await apply($, shared.value)

    void refresh($)
    $.clock.every(EVERY_MS, () => refresh($))
    return next(e)
  })

  // A session that ends hands the polling on at once instead of after its lease lapses.
  on('session.end', async ($, e, next) => {
    const lease = (await $.store.get('lease')) as { session: string } | undefined
    if (lease?.session === (await $.session.id())) await $.store.delete('lease')
    return next(e)
  })

  on('command.run', { command: 'branching' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'refresh') await refresh($, true)
    // Before the first check has finished, wait for it instead of answering "checking…".
    else if ((await read($, check)).kind === 'checking') await refresh($)
    const c = await read($, check)
    const now = await $.clock.now()
    if (arg === 'off') {
      if (c.kind !== 'on') return { text: `${statusText(c)}. Nothing to turn off.` }
      return { text: await turnOff($, c.branches) }
    }
    const extra =
      c.kind === 'on'
        ? `\n${c.branches.map(b => `- ${b.name} on ${b.project} (${b.status})${branchFacts(b, now, c.ratePerHour)}`).join('\n')}${c.unchecked.length ? `\nNot checked: ${c.unchecked.join(', ')}` : ''}\nRun /branching off to delete them (asks first).`
        : c.kind === 'unknown'
          ? `\n${c.reason}`
          : ''
    return { text: `${statusText(c, now)}${extra}` }
  })

  // A small chip in the hint line under the chat box, beside the app's own hints (kept as drawn). The desktop draws
  // that line whole, a display="none" Box included, so nothing there waits for a hover: the chip is a button, and a
  // click opens the details above the prompt, where rows and buttons draw as meant.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const engine = await next(e)
    const c = await read($, check)
    if (c.kind === 'checking') return engine
    const { Box, Button, Text } = $.ui.resolve(e)
    // The chip: one plain Button with a Text child, which the desktop draws clickable (one with only a label was
    // not). The desktop draws a Button in its own colours, so the colour is an emoji: 🟢 on, 🟡 unknown.
    const chipOf = (dot: string, text: string) => (
      <Button key="chip" plain onPress={() => update($, isOpen, open => !open)}>
        <Text>
          {dot} {text}
        </Text>
      </Button>
    )

    let chip
    if (c.kind === 'none') {
      chip = <Text dimColor>No branching detected</Text>
    } else if (c.kind === 'unknown') {
      chip = chipOf('🟡', 'Branching unknown')
    } else {
      const line = summaryLine(c.branches, now(c), c.ratePerHour)
      chip = chipOf('🟢', line ? `Branching on · ${line}` : 'Branching on')
    }
    return (
      <Box flexDirection="row" gap={2}>
        {engine}
        {chip}
      </Box>
    )
  })

  // The details, above the prompt while opened: each branch with its age, cost and Turn off; or why the check failed.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const c = await read($, check)
    if (e.props.hasSurvey || !(await read($, isOpen)) || (c.kind !== 'on' && c.kind !== 'unknown')) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const hide = <Button key="hide" label="Hide" plain dimColor onPress={() => update($, isOpen, () => false)} />

    if (c.kind === 'unknown') {
      return (
        <Box flexDirection="row" gap={1}>
          <Text color="warning">Branching unknown:</Text>
          <Text dimColor wrap="truncate-end">
            {c.reason}
          </Text>
          <Button key="retry" label="Retry" plain onPress={() => refresh($, true)} />
          {hide}
        </Box>
      )
    }

    const at = await $.clock.now()
    const busy = await read($, deleting)
    return (
      <Box flexDirection="column">
        {c.branches.map(b => {
          const ms = ageMs(b, at)
          const cost = costSoFar(b, at, c.ratePerHour)
          return (
            <Box key={b.id} flexDirection="row" gap={1}>
              <Text color="success">●</Text>
              <Text>
                {b.name} on {b.project}
              </Text>
              <Text dimColor>
                {[ms === undefined ? undefined : `up ${ageText(ms)}`, cost === undefined ? undefined : moneyText(cost)].filter(Boolean).join(' · ')}
              </Text>
              {busy.includes(b.id) ? (
                <Text dimColor>deleting…</Text>
              ) : (
                <Button key={`off-${b.id}`} label="Turn off" plain onPress={() => void turnOff($, [b])} />
              )}
            </Box>
          )
        })}
        <Box flexDirection="row" gap={2}>
          {c.ratePerHour !== undefined ? <Text dimColor>{moneyText(c.ratePerHour)}/h per branch</Text> : null}
          {c.unchecked.length ? <Text dimColor>Not checked: {c.unchecked.join(', ')}</Text> : null}
          {c.branches.length > 1 && !c.branches.some(b => busy.includes(b.id)) ? (
            <Button key="off-all" label={`Turn off all ${c.branches.length}`} plain dimColor onPress={() => void turnOff($, c.branches)} />
          ) : null}
          {hide}
        </Box>
      </Box>
    )
  })
}
