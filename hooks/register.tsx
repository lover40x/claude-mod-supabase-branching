import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Branch, Check, Feature, FeatureStatus, TailscaleCheck } from '../types'
import { parseServe, parseStatus, portOf, tailscaleText, targetText } from './tailscale'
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
const tailscale = atom({ plugin: 'supabase-branching-status', key: 'tailscale' } as const, { kind: 'checking' } as TailscaleCheck)
const tailscaleBusy = atom({ plugin: 'supabase-branching-status', key: 'tailscaleBusy' } as const, false)
const keyBusy = atom({ plugin: 'supabase-branching-status', key: 'keyBusy' } as const, false)
const keyReady = atom({ plugin: 'supabase-branching-status', key: 'keyReady' } as const, false)
const features = atom({ plugin: 'supabase-branching-status', key: 'features' } as const, {} as Record<string, FeatureStatus>)
const featureBusy = atom({ plugin: 'supabase-branching-status', key: 'featureBusy' } as const, {} as Record<string, { want: string; at: number }>)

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

// ---- Tailscale: what this Mac shares (Funnel or Serve), read from the local CLI every 20 s in each session.
const TS_EVERY_MS = 20_000
// The CLI is on PATH in a terminal; the desktop app's PATH may lack /usr/local/bin, so the usual places follow.
const TS_BINS = ['tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
// The userConfig settings (plugin.json), set by register: what Start a branch, Turn off, Share and Stop sharing hand to
// Claude, and the key button's command.
const prompts = { start: 'Start a Supabase development branch for testing.', stop: '', share: '', unshare: '' }
const key = { command: '', cwd: '', label: 'Load key', done: '', needs: '' }
// The featuresDir setting: the folder where a branch's launcher writes <branch ref>.json, its features as started; and
// featurePrompt, what a feature's switch hands to Claude, followed by "<name> <on|off>" (and "confirmed" when the
// person already said yes to an outside feature here). Either empty: no feature rows.
const feature = { dir: '', prompt: '' }
// A switch not seen in the status file after this long is dropped (Claude was told no, or the restart failed).
const FEATURE_BUSY_MS = 3 * 60_000
// While the details are open on a running branch, how often to look for the key command's file (keyNeedsFile).
const KEY_FILE_EVERY_MS = 5_000
let tsBin: string | undefined
let tsInFlight: Promise<void> | undefined

// Runs the tailscale CLI; undefined when no copy of it starts.
async function ts($: EngineInterface, args: string[], timeoutMs = 10_000) {
  for (const bin of tsBin ? [tsBin] : TS_BINS) {
    try {
      const r = await $.process.run([bin, ...args], { timeoutMs })
      tsBin = bin
      return r
    } catch (err) {
      // Started but still running at the timeout: say so, don't try the next copy.
      if (tsBin) throw err
    }
  }
  return undefined
}

async function lookTailscale($: EngineInterface): Promise<TailscaleCheck> {
  const at = await $.clock.now()
  try {
    const status = await ts($, ['status', '--json', '--peers=false'])
    if (!status) return { kind: 'missing', at }
    const { state, host } = parseStatus(status.stdout)
    if (state !== 'Running') return { kind: 'disconnected', at, state }
    const serve = await ts($, ['funnel', 'status', '--json'])
    if (!serve || serve.exitCode !== 0) return { kind: 'unknown', at, reason: shortError(serve?.stderr || 'funnel status failed') }
    const shares = parseServe(serve.stdout, host)
    return shares.length ? { kind: 'on', at, host, shares } : { kind: 'off', at, host }
  } catch (err) {
    return { kind: 'unknown', at, reason: err instanceof Error ? err.message : String(err) }
  }
}

function refreshTailscale($: EngineInterface): Promise<void> {
  if (!tsInFlight) {
    tsInFlight = lookTailscale($)
      .then(t => update($, tailscale, () => t))
      .then(() => undefined)
      .finally(() => (tsInFlight = undefined))
  }
  return tsInFlight
}

async function busyWhile($: EngineInterface, work: () => Promise<void>) {
  await update($, tailscaleBusy, () => true)
  try {
    await work()
  } finally {
    await update($, tailscaleBusy, () => false)
    await refreshTailscale($)
  }
}

// Stops every Funnel and Serve share on this Mac.
function tailscaleOff($: EngineInterface): Promise<void> {
  return busyWhile($, async () => {
    const r = await ts($, ['funnel', 'reset'])
    $.ui.toast(r?.exitCode === 0 ? 'Tailscale: stopped sharing.' : `Tailscale: could not stop sharing (${shortError(r?.stderr || 'no tailscale CLI')})`)
  })
}

// Asks which local port, then shares it publicly with Funnel. Anyone with the link can open it, so it asks first.
async function tailscaleOn($: EngineInterface): Promise<void> {
  const t = await read($, tailscale)
  if (t.kind === 'disconnected') {
    $.ui.toast('Tailscale is not connected: connect it in the Tailscale app, then try again.', { timeoutMs: 8000 })
    return
  }
  const last = ((await $.store.get('tailscalePort')) as number | undefined) ?? 3000
  let answer: string
  try {
    answer = await $.ui.ask(
      `Share which local port publicly with Tailscale Funnel? Anyone with the link can open it. Pick or type a port.`,
      { options: [String(last), 'Cancel'], header: 'Tailscale' },
    )
  } catch {
    return
  }
  const port = portOf(answer)
  if (port === undefined) {
    if (answer !== 'Cancel') $.ui.toast(`Not shared: "${answer}" is not a port.`)
    return
  }
  await $.store.set('tailscalePort', port)
  await busyWhile($, async () => {
    try {
      const r = await ts($, ['funnel', '--bg', String(port)], 20_000)
      const out = `${r?.stdout ?? ''}${r?.stderr ?? ''}`
      const enable = /https:\/\/login\.tailscale\.com\/f\/funnel\S*/.exec(out)?.[0]
      if (enable) $.ui.toast(`Funnel is not enabled on your tailnet. Enable it at ${enable}, then try again.`, { timeoutMs: 15000 })
      else if (r?.exitCode === 0) $.ui.toast(`Tailscale: sharing :${port} publicly.`)
      else $.ui.toast(`Tailscale: could not share :${port} (${shortError(out || 'no tailscale CLI')})`, { timeoutMs: 10000 })
    } catch {
      // `funnel --bg` waits while Funnel is not enabled on the tailnet.
      $.ui.toast('Tailscale did not finish: Funnel may not be enabled on your tailnet (run `tailscale funnel --bg <port>` once to get the link).', { timeoutMs: 15000 })
    }
  })
}

// With the sharePrompt / unsharePrompt settings and a branch running, the switches hand the work to Claude (a skill
// that puts a password gate in front of the branch's dev server, and deletes the password afterwards).
async function branchRunning($: EngineInterface): Promise<boolean> {
  return (await read($, check)).kind === 'on'
}
async function shareOn($: EngineInterface): Promise<void> {
  if (prompts.share && (await branchRunning($))) {
    await update($, isOpen, () => false)
    handOff($, prompts.share)
    return
  }
  await tailscaleOn($)
}
async function shareOff($: EngineInterface): Promise<void> {
  if (prompts.unshare && (await branchRunning($))) {
    await update($, isOpen, () => false)
    handOff($, prompts.unshare)
    return
  }
  await tailscaleOff($)
}

// Whether the keyNeedsFile setting's file exists (absolute, or in keyCwd); true when no file is set. A branch shows up
// running minutes before the skill that started it has written its keys, and the key command fails until then, so the
// button waits for this file instead of being pressed too early.
async function lookKeyFile($: EngineInterface): Promise<boolean> {
  if (!key.needs) return true
  let ready = false
  try {
    const r = await $.process.run(['/bin/test', '-e', key.needs], { timeoutMs: 5_000, ...(key.cwd ? { cwd: key.cwd } : {}) })
    ready = r.exitCode === 0
  } catch {
    ready = false
  }
  if ((await read($, keyReady)) !== ready) await update($, keyReady, () => ready)
  return ready
}

// Looks for the key file only while someone can see the button: details open, a branch running.
async function watchKeyFile($: EngineInterface): Promise<void> {
  if (!key.needs || !key.command) return
  if (!(await read($, isOpen)) || (await read($, check)).kind !== 'on') return
  await lookKeyFile($)
}

// A launcher's status file, checked so a malformed one shows nothing instead of breaking the details.
function parseFeatureStatus(text: string): FeatureStatus | undefined {
  try {
    const v = JSON.parse(text) as Partial<FeatureStatus>
    if (typeof v.branchRef !== 'string' || !Array.isArray(v.features)) return undefined
    const list = v.features
      .filter((f): f is Feature => !!f && typeof f.name === 'string' && typeof f.state === 'string')
      .map(f => ({ name: f.name, label: typeof f.label === 'string' && f.label ? f.label : f.name, state: f.state, outside: f.outside === true }))
    return { repo: typeof v.repo === 'string' ? v.repo : '', branchRef: v.branchRef, at: Number(v.at) || 0, features: list }
  } catch {
    return undefined
  }
}

// Reads each running branch's status file; a branch without one (another launcher, not started yet) shows no rows.
// Clears a pending switch once the file shows the wanted state, or after FEATURE_BUSY_MS.
async function lookFeatures($: EngineInterface): Promise<void> {
  if (!feature.dir) return
  const c = await read($, check)
  const refs = c.kind === 'on' ? c.branches.map(b => b.ref).filter((r): r is string => !!r) : []
  const next: Record<string, FeatureStatus> = {}
  for (const ref of refs) {
    try {
      const s = parseFeatureStatus(await $.fs.read(`${feature.dir}/${ref}.json`))
      if (s && s.branchRef === ref) next[ref] = s
    } catch {
      // No file: nothing to show for this branch.
    }
  }
  const before = await read($, features)
  if (JSON.stringify(before) !== JSON.stringify(next)) await update($, features, () => next)
  const now = await $.clock.now()
  const busy = await read($, featureBusy)
  const kept = Object.fromEntries(
    Object.entries(busy).filter(([k, b]) => {
      const [ref, name] = k.split(':')
      const seen = next[ref ?? '']?.features.find(f => f.name === name)
      return seen?.state !== b.want && now - b.at < FEATURE_BUSY_MS
    }),
  )
  if (Object.keys(kept).length !== Object.keys(busy).length) await update($, featureBusy, () => kept)
}

// Looks only while someone can see the rows: details open, a branch running.
async function watchFeatures($: EngineInterface): Promise<void> {
  if (!feature.dir) return
  if (!(await read($, isOpen)) || (await read($, check)).kind !== 'on') return
  await lookFeatures($)
}

// A feature's switch: asks first before turning on one that reaches people outside, then hands the change to Claude,
// which saves it for this run and restarts the branch's server. The row shows "switching…" until the file agrees.
async function setFeature($: EngineInterface, ref: string, f: Feature, want: 'on' | 'off'): Promise<void> {
  if (!feature.prompt) return
  let confirmed = false
  if (want === 'on' && f.outside) {
    const yes = `Turn on ${f.label}`
    let answer: string
    try {
      answer = await $.ui.ask(
        `Turn on ${f.label} on the production copy? It can reach real people (it sends for real, to the people in the copied data). The server restarts.`,
        { options: [yes, 'Cancel'], header: 'Feature' },
      )
    } catch {
      return
    }
    if (answer !== yes) {
      $.ui.toast(`${f.label} stays off.`)
      return
    }
    confirmed = true
  }
  const at = await $.clock.now()
  await update($, featureBusy, b => ({ ...b, [`${ref}:${f.name}`]: { want, at } }))
  handOff($, `${feature.prompt} ${f.name} ${want}${confirmed ? ' confirmed' : ''}`)
}

// A click on the chip opens or closes the details; opening looks for the key file and the features at once.
async function toggleDetails($: EngineInterface): Promise<void> {
  await update($, isOpen, open => !open)
  await watchKeyFile($)
  await watchFeatures($)
}

// The key button: runs the keyCommand setting on the person's own press (so it may read what Claude may not), shows
// its last line, and on success tells Claude (keyDonePrompt) so it can restart what needs the key.
async function loadKey($: EngineInterface): Promise<void> {
  const argv = key.command.split(/\s+/).filter(Boolean)
  if (!argv.length) return
  if (!(await lookKeyFile($))) {
    $.ui.toast(`${key.label}: the branch's keys aren't written yet (${key.needs}). The button comes back once they are.`, { timeoutMs: 8000 })
    return
  }
  await update($, keyBusy, () => true)
  try {
    const r = await $.process.run(argv, { timeoutMs: 60_000, ...(key.cwd ? { cwd: key.cwd } : {}) })
    const said = (r.exitCode === 0 ? r.stdout : r.stderr || r.stdout).trim().split('\n').at(-1) ?? ''
    if (r.exitCode !== 0) {
      $.ui.toast(`${key.label} failed: ${shortError(said || `exit ${r.exitCode}`)}`, { timeoutMs: 10000 })
      return
    }
    $.ui.toast(`${key.label}: ${said || 'done'}`, { timeoutMs: 6000 })
    if (key.done) handOff($, key.done)
  } catch (err) {
    $.ui.toast(`${key.label} failed: ${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 10000 })
  } finally {
    await update($, keyBusy, () => false)
  }
}

// Asks Claude in this session to start a branch (the startPrompt setting): it needs a project and a name, costs by
// the hour, and may have steps of its own (fetch main, migrations, a dev server), so Claude runs it, not the mod.
async function branchingOn($: EngineInterface): Promise<void> {
  await update($, isOpen, () => false)
  handOff($, prompts.start)
}

// Hands a setting's text to the session once it is idle: "/name args" runs that slash command (a skill included) as
// if typed, since a submitted prompt may not start with "/"; anything else goes in as a prompt.
function handOff($: EngineInterface, text: string): void {
  const slash = /^\/(\S+)\s*([\s\S]*)$/.exec(text)
  const sent = slash ? $.command.run({ command: slash[1] ?? '', args: slash[2] ?? '' }) : $.prompt.submit({ text })
  void Promise.resolve(sent).catch(err => $.ui.toast(`Could not run ${text}: ${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 10000 }))
}

// With the stopPrompt setting: asks first, naming the branches, then hands the teardown to Claude (a skill that also
// stops its dev server and removes local keys) instead of deleting through the connector.
async function handOffStop($: EngineInterface, targets: readonly Branch[]): Promise<string> {
  const names = targets.map(b => `${b.name} on ${b.project}`).join(', ')
  const yes = 'Tear down'
  let answer: string
  try {
    answer = await $.ui.ask(`Tear down ${names}? Claude will run: ${prompts.stop}`, { options: [yes, 'Cancel'], header: 'Supabase' })
  } catch {
    return 'Nothing torn down.'
  }
  if (answer !== yes) {
    $.ui.toast('Nothing torn down.')
    return 'Nothing torn down.'
  }
  await update($, isOpen, () => false)
  handOff($, prompts.stop)
  return `Asked Claude to tear down ${names}.`
}

// The chip's colour follows branching alone: 🟢 a branch running, 🔴 none, 🟡 the check failed; no chip while still
// checking. Tailscale adds "🌐 On" to its text while sharing, never a colour; its switch is a row in the details.
function dotOf(c: Check): string | undefined {
  return c.kind === 'on' ? '🟢' : c.kind === 'none' ? '🔴' : c.kind === 'unknown' ? '🟡' : undefined
}

// Asks first, naming each branch and project; deletes only on the exact confirm label.
async function turnOff($: EngineInterface, branches: readonly Branch[]): Promise<string> {
  const targets = branches.filter(b => b.id && b.projectRef)
  if (!targets.length) return 'No branch to turn off.'
  if (prompts.stop) return handOffStop($, targets)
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

export const register: Register = (on, options) => {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  prompts.start = text(options.startPrompt) || prompts.start
  prompts.stop = text(options.stopPrompt)
  prompts.share = text(options.sharePrompt)
  prompts.unshare = text(options.unsharePrompt)
  key.command = text(options.keyCommand)
  key.cwd = text(options.keyCwd)
  key.label = text(options.keyLabel) || key.label
  key.done = text(options.keyDonePrompt)
  key.needs = text(options.keyNeedsFile)
  feature.dir = text(options.featuresDir).replace(/\/+$/, '')
  feature.prompt = text(options.featurePrompt)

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
    void refreshTailscale($)
    $.clock.every(TS_EVERY_MS, () => refreshTailscale($))
    if (key.needs && key.command) $.clock.every(KEY_FILE_EVERY_MS, () => watchKeyFile($))
    if (feature.dir) $.clock.every(KEY_FILE_EVERY_MS, () => watchFeatures($))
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
    if (arg === 'refresh') await Promise.all([refresh($, true), refreshTailscale($)])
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
    const t = await read($, tailscale)
    return { text: `${statusText(c, now)}${extra}${t.kind === 'missing' ? '' : `\n${tailscaleText(t)}`}` }
  })

  // A small chip in the hint line under the chat box, beside the app's own hints (kept as drawn). The desktop draws
  // that line whole, a display="none" Box included, so nothing there waits for a hover: the chip is a button, and a
  // click opens the details above the prompt, where rows and buttons draw as meant.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const engine = await next(e)
    const c = await read($, check)
    const dot = dotOf(c)
    if (!dot) return engine
    const { Box, Button, Text } = $.ui.resolve(e)

    const t = await read($, tailscale)
    const branching =
      c.kind === 'on'
        ? ['Branching on', summaryLine(c.branches, now(c), c.ratePerHour)].filter(Boolean).join(' · ')
        : c.kind === 'none'
          ? 'No branching'
          : 'Branching unknown'
    // Tailscale joins the chip only while it shares something (a link someone could open); off says nothing.
    const text = t.kind === 'on' ? `${branching} · 🌐 On` : branching
    // One plain Button with a Text child, which the desktop draws clickable (one with only a label was not). The
    // desktop draws a Button in its own colours, so the colour is an emoji.
    return (
      <Box flexDirection="row" gap={2}>
        {engine}
        <Button key="chip" plain onPress={() => toggleDetails($)}>
          <Text>
            {dot} {text}
          </Text>
        </Button>
      </Box>
    )
  })

  // The details, above the prompt while opened: a Supabase part (each branch with its age, cost and Turn off, or
  // Start a branch) and a Tailscale part (each share with Turn off, or Share a port).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || !(await read($, isOpen))) return next(e)
    const c = await read($, check)
    const t = await read($, tailscale)
    const { Box, Button, Text } = $.ui.resolve(e)
    const at = await $.clock.now()
    const busy = await read($, deleting)
    const tsBusy = await read($, tailscaleBusy)
    const kBusy = await read($, keyBusy)
    const kReady = !key.needs || (await read($, keyReady))
    const running = c.kind === 'on'

    // Every row: what it is on the left, its buttons on the right edge. Buttons are drawn with their chrome (no
    // `plain`, which a desktop drew as bare text), all one colour (`secondary`); rows spaced (rowGap) since a button
    // is taller than a line of text and touching rows overlapped.
    const row = (k: string, left: RenderChildren, right: RenderChildren) => (
      <Box key={k} flexDirection="row" justifyContent="space-between" alignItems="center" width="100%" gap={2}>
        <Box key={`${k}-l`} flexDirection="row" gap={1} flexShrink={1}>
          {left}
        </Box>
        <Box key={`${k}-r`} flexDirection="row" gap={1} flexShrink={0}>
          {right}
        </Box>
      </Box>
    )

    let supabase
    if (c.kind === 'on') {
      supabase = (
        <Box key="supabase" flexDirection="column" width="100%" rowGap={1}>
          {c.branches.map(b => {
            const ms = ageMs(b, at)
            const cost = costSoFar(b, at, c.ratePerHour)
            return row(
              b.id,
              [
                <Text key="dot" color="success">●</Text>,
                <Text key="name">
                  {b.name} on {b.project}
                </Text>,
                <Text key="facts" dimColor>
                  {[ms === undefined ? undefined : `up ${ageText(ms)}`, cost === undefined ? undefined : moneyText(cost)].filter(Boolean).join(' · ')}
                </Text>,
              ],
              busy.includes(b.id) ? (
                <Text dimColor>deleting…</Text>
              ) : (
                <Button key={`off-${b.id}`} label="Turn off" variant="secondary" onPress={() => void turnOff($, [b])} />
              ),
            )
          })}
          {key.command
            ? row(
                'key',
                [<Text key="dot" dimColor>●</Text>, <Text key="what">Keys the branch's server needs</Text>],
                kBusy ? (
                  <Text dimColor>loading…</Text>
                ) : !kReady ? (
                  <Text key="key-wait" dimColor>waiting for branch keys…</Text>
                ) : (
                  <Button key="key-load" label={key.label} variant="secondary" onPress={() => void loadKey($)} />
                ),
              )
            : null}
          {c.ratePerHour !== undefined || c.unchecked.length || c.branches.length > 1
            ? row(
                'facts',
                [
                  c.ratePerHour !== undefined ? <Text key="rate" dimColor>{moneyText(c.ratePerHour)}/h per branch</Text> : null,
                  c.unchecked.length ? <Text key="unchecked" dimColor>Not checked: {c.unchecked.join(', ')}</Text> : null,
                ],
                c.branches.length > 1 && !c.branches.some(b => busy.includes(b.id)) ? (
                  <Button key="off-all" label={`Turn off all ${c.branches.length}`} variant="secondary" onPress={() => void turnOff($, c.branches)} />
                ) : null,
              )
            : null}
        </Box>
      )
    } else if (c.kind === 'unknown') {
      supabase = row(
        'supabase',
        [
          <Text key="what" color="warning">Branching unknown:</Text>,
          <Text key="why" dimColor wrap="truncate-end">
            {c.reason}
          </Text>,
        ],
        <Button key="retry" label="Retry" variant="secondary" onPress={() => refresh($, true)} />,
      )
    } else {
      supabase = row(
        'supabase',
        [<Text key="dot" dimColor>●</Text>, <Text key="what">{c.kind === 'none' ? 'No Supabase branch running' : 'Supabase branching: checking…'}</Text>],
        c.kind === 'none' ? <Button key="branch-on" label="Start a branch" variant="secondary" onPress={() => void branchingOn($)} /> : null,
      )
    }

    // A row per feature of each running branch whose launcher wrote a status file: on or off, and its switch.
    const statuses = running ? Object.values(await read($, features)) : []
    const fBusy = await read($, featureBusy)
    const many = statuses.length > 1
    const featureRows = statuses.flatMap(s =>
      s.features.map(f => {
        const isOn = f.state === 'on'
        const pending = fBusy[`${s.branchRef}:${f.name}`]
        return row(
          `feat-${s.branchRef}-${f.name}`,
          [
            isOn ? <Text key="dot" color="success">●</Text> : <Text key="dot" dimColor>●</Text>,
            <Text key="name">{many && s.repo ? `${f.label} (${s.repo})` : f.label}</Text>,
            <Text key="state" dimColor>
              {isOn ? 'on' : f.state === 'off' ? (f.outside ? 'off · reaches people outside' : 'off') : f.state}
            </Text>,
          ],
          pending ? (
            <Text key="wait" dimColor>switching {pending.want}…</Text>
          ) : feature.prompt ? (
            <Button
              key={`feat-${f.name}`}
              label={isOn ? 'Turn off' : 'Turn on'}
              variant="secondary"
              onPress={() => void setFeature($, s.branchRef, f, isOn ? 'off' : 'on')}
            />
          ) : null,
        )
      }),
    )

    let tailnet
    if (t.kind === 'on') {
      tailnet = (
        <Box key="tailscale" flexDirection="column" width="100%" rowGap={1}>
          {t.shares.map((s, i) =>
            row(
              s.url,
              [
                <Text key="dot" color="success">●</Text>,
                <Text key="name">Tailscale</Text>,
                <Text key="kind">{s.isPublic ? 'Funnel (public)' : 'Serve (tailnet)'}</Text>,
                <Text key="url">{s.url}</Text>,
                <Text key="to" dimColor>→ {targetText(s.target)}</Text>,
              ],
              // One Stop sharing for all shares, on the first row.
              i > 0 ? null : tsBusy ? <Text dimColor>working…</Text> : <Button key="ts-off" label="Stop sharing" variant="secondary" onPress={() => void shareOff($)} />,
            ),
          )}
        </Box>
      )
    } else if (t.kind === 'off' || t.kind === 'disconnected') {
      tailnet = row(
        'tailscale',
        [
          <Text key="dot" dimColor>●</Text>,
          <Text key="name">Tailscale</Text>,
          <Text key="what" dimColor>{t.kind === 'off' ? 'not sharing' : `not connected (${t.state})`}</Text>,
        ],
        tsBusy ? (
          <Text dimColor>working…</Text>
        ) : t.kind === 'off' ? (
          <Button key="ts-on" label={prompts.share && running ? 'Share publicly' : 'Share a port'} variant="secondary" onPress={() => void shareOn($)} />
        ) : (
          <Text dimColor>connect in the Tailscale app</Text>
        ),
      )
    } else if (t.kind === 'unknown') {
      tailnet = row(
        'tailscale',
        [
          <Text key="what" color="warning">Tailscale unknown:</Text>,
          <Text key="why" dimColor wrap="truncate-end">
            {t.reason}
          </Text>,
        ],
        <Button key="ts-retry" label="Retry" variant="secondary" onPress={() => void refreshTailscale($)} />,
      )
    }

    return (
      <Box flexDirection="column" width="100%" rowGap={1}>
        {supabase}
        {/* Features: what runs beside the branch, each a row with its own switch: the server's, then Tailscale. */}
        {tailnet || featureRows.length ? <Text key="features" dimColor>Features</Text> : null}
        {featureRows}
        {tailnet ?? null}
        <Box key="foot" flexDirection="row" justifyContent="flex-end" width="100%">
          <Button key="hide" label="Hide" role="dismiss" onPress={() => update($, isOpen, () => false)} />
        </Box>
      </Box>
    )
  })
}
