import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const HINT = {
  plugin: 'supabase-branching-status',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
} as const

const NOW = Date.parse('2026-11-28T06:00:00Z')

const BAND = {
  plugin: 'supabase-branching-status',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

const PROJECTS = [
  { id: 'aaaaaaaaaaaaaaaaaaaa', ref: 'aaaaaaaaaaaaaaaaaaaa', name: 'Shop', organization_id: 'org1', status: 'ACTIVE_HEALTHY' },
  { id: 'bbbbbbbbbbbbbbbbbbbb', ref: 'bbbbbbbbbbbbbbbbbbbb', name: 'Warehouse', organization_id: 'org1', status: 'ACTIVE_HEALTHY' },
]
const MAIN = (ref: string) => ({ id: `main-${ref}`, name: 'main', is_default: true, project_ref: ref, status: 'FUNCTIONS_DEPLOYED' })
const E2E = { id: 'b-e2e', name: 'e2e-prerelease', is_default: false, project_ref: 'newref', status: 'FUNCTIONS_DEPLOYED' }

const HOST = 'mac.tail0000.ts.net'
type Tailnet = { state: string; serve?: unknown }
const funnelOn = (port: number) => ({
  TCP: { '443': { HTTPS: true } },
  Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } },
  AllowFunnel: { [`${HOST}:443`]: true },
})

type Reply = { content: { type: 'text'; text: string }[]; isError: boolean }
const ok = (v: unknown): Reply => ({ content: [{ type: 'text', text: JSON.stringify(v) }], isError: false })
const fail = (text: string): Reply => ({ content: [{ type: 'text', text }], isError: true })

// A stand-in Supabase connector: `branches` per project ref, every call it got in `calls`.
function stubConnector(
  on: On,
  world: { projects?: Reply; branches: Record<string, Reply>; rate?: Reply; tailscale?: Tailnet; keyFile?: boolean },
  store: Record<string, unknown> = {},
) {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  const statuses: (string | undefined)[] = []
  const asked: string[] = []
  const prompts: string[] = []
  const tsRuns: string[] = []
  const keyRuns: { argv: string[]; cwd?: string }[] = []
  const fileLooks: { path: string; cwd?: string }[] = []
  let answer = 'Delete branch'
  mock.store(on, store)
  mock.clock(on, { now: NOW })
  // A stand-in tailscale CLI: none at all while `world.tailscale` is absent.
  on('process.run', (_, e) => {
    // A stand-in key command (KEY below): records its argv and folder, answers names only.
    if (e.argv[0] === '/usr/local/bin/node') {
      keyRuns.push({ argv: [...e.argv], cwd: e.init?.cwd })
      return { value: { exitCode: 0, stdout: 'added to branch.env: HUB_API_URL, HUB_API_KEY\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    // A stand-in `test -e` for the key file: there while `world.keyFile` is true.
    if (e.argv[0] === '/bin/test') {
      fileLooks.push({ path: e.argv.at(-1) ?? '', cwd: e.init?.cwd })
      return { value: { exitCode: world.keyFile ? 0 : 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const t = world.tailscale
    if (!t) throw new Error(`spawn ${e.argv[0]} ENOENT`)
    const args = e.argv.slice(1).join(' ')
    tsRuns.push(args)
    const out = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'status --json --peers=false') return out(JSON.stringify({ BackendState: t.state, Self: { DNSName: `${HOST}.` } }))
    if (args === 'funnel status --json') return out(t.serve ? JSON.stringify(t.serve) : '{}')
    if (args === 'funnel reset') {
      t.serve = undefined
      return out('')
    }
    const share = /^funnel --bg (\d+)$/.exec(args)
    if (share) {
      t.serve = funnelOn(Number(share[1]))
      return out(`Available on the internet:\nhttps://${HOST}/\n`)
    }
    return out('', 1)
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text, context: [] }
  })
  // A skill the mod's prompts name, recorded as typed.
  on('command.run', { command: 'poom-e2e-branching' }, (_, e) => {
    prompts.push(`/${e.command} ${e.args}`)
    return { text: '' }
  })
  on('command.register', () => ({ value: { command: 'branching' } }))
  on('session.id', () => ({ value: 'this-session' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The app's own hint line, which the chip sits beside.
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>? for shortcuts</Text>
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0]?.question ?? ''
    asked.push(q)
    return { result: { questions: e.questions, answers: { [q]: answer } } }
  })
  on('mcp.call', (_, e) => {
    calls.push({ tool: e.tool, args: { ...e.args } })
    if (e.server !== 'plugin:supabase:supabase') return { value: fail('no such server') }
    if (e.tool === 'list_projects') return { value: world.projects ?? ok({ projects: PROJECTS }) }
    if (e.tool === 'list_branches') return { value: world.branches[String(e.args.project_id)] ?? ok({ branches: [] }) }
    if (e.tool === 'get_cost') return { value: world.rate ?? fail('no cost') }
    if (e.tool === 'delete_branch') {
      world.branches['aaaaaaaaaaaaaaaaaaaa'] = ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa')] })
      return { value: ok({ success: true }) }
    }
    return { value: fail('unexpected tool') }
  })
  return {
    calls,
    asked,
    prompts,
    tsRuns,
    keyRuns,
    fileLooks,
    answer: (a: string) => (answer = a),
    statuses,
    deletes: () => calls.filter(c => c.tool === 'delete_branch').map(c => c.args),
  }
}

const RUN = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const

async function statusOf($: Engine): Promise<string | undefined> {
  return (await $.command.run({ command: 'branching', args: '', ...RUN })).text?.split('\n')[0]
}

// A click on the chip under the chat box, then the details above the prompt.
async function openDetails($: Engine, surface: 'terminal' | 'desktop' = 'desktop') {
  const hint = await $.ui.mount({ ...HINT, surface })
  await hint.press({ key: 'chip' })
  await hint.unmount()
  return $.ui.mount({ ...BAND, surface })
}

async function start($: Engine) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // `refresh` waits on a check of its own, past the shared result and the lease.
  await $.command.run({ command: 'branching', args: 'refresh', ...RUN })
}

test('no non-default branch and no tailscale CLI reads a red "No branching" chip beside the app hint', async ($, on) => {
  const c = stubConnector(on, {
    branches: {
      aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa')] }),
      bbbbbbbbbbbbbbbbbbbb: ok({ branches: [MAIN('bbbbbbbbbbbbbbbbbbbb')] }),
    },
  })
  await start($)
  expect(await statusOf($)).toBe('No branching detected')
  const ui = await $.ui.mount({ ...HINT, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /No branching/ }))?.text).toBe('🔴 No branching')
  expect((await ui.find({ type: 'Text', text: /shortcuts/ }))?.text).toBe('? for shortcuts')
  await ui.unmount()
  // Without a tailscale CLI, /branching says nothing of Tailscale and the details have no Tailscale row.
  expect((await $.command.run({ command: 'branching', args: '', ...RUN })).text).not.toContain('Tailscale')
  const band = await openDetails($)
  expect(await band.find({ key: 'branch-on' })).toBeDefined()
  expect(await band.find({ key: 'ts-on' })).toBeUndefined()
  await band.unmount()
})

test('the chip colour follows branching alone; "🌐 On" only while Tailscale shares; Tailscale is a feature row', async ($, on) => {
  const tailnet: Tailnet = { state: 'Running' }
  const world = { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa')] }) } as Record<string, Reply>, tailscale: tailnet }
  stubConnector(on, world)
  const chip = async () => {
    await $.command.run({ command: 'branching', args: 'refresh', ...RUN })
    const ui = await $.ui.mount({ ...HINT, surface: 'desktop' })
    const text = (await ui.find({ type: 'Text', text: /ranching/ }))?.text
    await ui.unmount()
    return text
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(await chip()).toBe('🔴 No branching')
  tailnet.serve = funnelOn(3180)
  expect(await chip()).toBe('🔴 No branching · 🌐 On')
  const sharing = await openDetails($)
  expect((await sharing.find({ type: 'Text', text: /Features/ }))?.text).toBe('Features')
  expect((await sharing.find({ type: 'Text', text: /^Tailscale$/ }))?.text).toBe('Tailscale')
  expect((await sharing.find({ type: 'Text', text: /Funnel/ }))?.text).toBe('Funnel (public)')
  await sharing.press({ key: 'hide' })
  await sharing.unmount()
  world.branches.aaaaaaaaaaaaaaaaaaaa = ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] })
  expect(await chip()).toBe('🟢 Branching on · 🌐 On')
  tailnet.serve = undefined
  expect(await chip()).toBe('🟢 Branching on')
  tailnet.state = 'Stopped'
  expect(await chip()).toBe('🟢 Branching on')
  expect((await $.command.run({ command: 'branching', args: '', ...RUN })).text).toContain('Tailscale: not connected (Stopped)')
})

test('Tailscale details: Share a port asks for the port, shares it with Funnel; Stop sharing resets', async ($, on) => {
  const tailnet: Tailnet = { state: 'Running' }
  const c = stubConnector(on, { branches: {}, tailscale: tailnet }, { tailscalePort: 3180 })
  c.answer('3180')
  await start($)
  const band = await openDetails($)
  expect((await band.find({ type: 'Text', text: /not sharing/ }))?.text).toBe('not sharing')
  expect((await band.find({ type: 'Text', text: /Features/ }))?.text).toBe('Features')
  await band.press({ key: 'ts-on' })
  await band.unmount()
  expect(c.asked.at(-1)).toContain('Anyone with the link can open it')
  expect(c.tsRuns).toContain('funnel --bg 3180')

  const shared = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await shared.find({ type: 'Text', text: /ts\.net/ }))?.text).toBe(`https://${HOST}`)
  expect((await shared.find({ type: 'Text', text: /Funnel/ }))?.text).toBe('Funnel (public)')
  await shared.press({ key: 'ts-off' })
  await shared.unmount()
  expect(c.tsRuns).toContain('funnel reset')
  const after = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await after.find({ key: 'ts-on' })).toBeDefined()
  await after.unmount()
})

test('Share a port cancelled runs no funnel', async ($, on) => {
  const c = stubConnector(on, { branches: {}, tailscale: { state: 'Running' } })
  c.answer('Cancel')
  await start($)
  const band = await openDetails($)
  await band.press({ key: 'ts-on' })
  await band.unmount()
  expect(c.tsRuns.some(r => r.startsWith('funnel --bg'))).toBe(false)
})

const SKILL = { options: { startPrompt: '/poom-e2e-branching start', stopPrompt: '/poom-e2e-branching stop' } }

test('with the prompts set, Start a branch sends the start prompt', SKILL, async ($, on) => {
  const c = stubConnector(on, { branches: {} })
  await start($)
  const band = await openDetails($)
  await band.press({ key: 'branch-on' })
  await band.unmount()
  expect(c.prompts).toEqual(['/poom-e2e-branching start'])
})

test('with a stop prompt, Turn off asks first, then hands the teardown to Claude and deletes nothing', SKILL, async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  c.answer('Tear down')
  await start($)
  const ui = await openDetails($)
  await ui.press({ key: 'off-b-e2e' })
  await ui.unmount()
  expect(c.asked).toEqual(['Tear down e2e-prerelease on Shop? Claude will run: /poom-e2e-branching stop'])
  expect(c.prompts).toEqual(['/poom-e2e-branching stop'])
  expect(c.deletes()).toEqual([])

  c.answer('Cancel')
  expect((await $.command.run({ command: 'branching', args: 'off', ...RUN })).text).toBe('Nothing torn down.')
  expect(c.prompts.length).toBe(1)
})

const KEY = {
  options: {
    keyCommand: '/usr/local/bin/node /skills/e2e/scripts/add-hub-key.mjs',
    keyCwd: '/work/app',
    keyLabel: 'Load hub key',
    keyDonePrompt: '/poom-e2e-branching key-loaded',
    sharePrompt: '/poom-e2e-branching share',
    unsharePrompt: '/poom-e2e-branching unshare',
  },
}

test('with a key command, a running branch shows the key button; a press runs it in its folder, then tells Claude', KEY, async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  await start($)
  const band = await openDetails($)
  expect(await band.find({ key: 'key-load' })).toBeDefined()
  await band.press({ key: 'key-load' })
  await band.unmount()
  expect(c.keyRuns).toEqual([{ argv: ['/usr/local/bin/node', '/skills/e2e/scripts/add-hub-key.mjs'], cwd: '/work/app' }])
  expect(c.prompts).toEqual(['/poom-e2e-branching key-loaded'])
})

const KEY_WAITS = { options: { ...KEY.options, keyNeedsFile: '.scratch/branch.env' } }

test('with keyNeedsFile, the key button waits until the file exists, then runs', KEY_WAITS, async ($, on) => {
  const world = { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) }, keyFile: false }
  const c = stubConnector(on, world)
  await start($)
  const band = await openDetails($)
  expect(c.fileLooks.at(-1)).toEqual({ path: '.scratch/branch.env', cwd: '/work/app' })
  expect(await band.find({ key: 'key-load' })).toBeUndefined()
  expect((await band.find({ type: 'Text', text: /waiting for branch keys/ }))?.text).toBe('waiting for branch keys…')
  await band.unmount()
  expect(c.keyRuns).toEqual([])

  // The start step writes the file; the next look (on opening, and every 5 s while open) brings the button back.
  world.keyFile = true
  const hint = await $.ui.mount({ ...HINT, surface: 'desktop' })
  await hint.press({ key: 'chip' })
  await hint.unmount()
  const ready = await openDetails($)
  expect(await ready.find({ type: 'Text', text: /waiting for branch keys/ })).toBeUndefined()
  await ready.press({ key: 'key-load' })
  await ready.unmount()
  expect(c.keyRuns.length).toBe(1)
  expect(c.prompts).toEqual(['/poom-e2e-branching key-loaded'])
})

test('no branch running: no key button, and Share asks for a port as before', KEY, async ($, on) => {
  const c = stubConnector(on, { branches: {}, tailscale: { state: 'Running' } })
  c.answer('Cancel')
  await start($)
  const band = await openDetails($)
  expect(await band.find({ key: 'key-load' })).toBeUndefined()
  await band.press({ key: 'ts-on' })
  await band.unmount()
  expect(c.asked.at(-1)).toContain('Anyone with the link can open it')
  expect(c.prompts).toEqual([])
})

test('with share prompts and a branch running, Share and Stop sharing hand off to Claude and run no funnel', KEY, async ($, on) => {
  const tailnet: Tailnet = { state: 'Running' }
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) }, tailscale: tailnet })
  await start($)
  const band = await openDetails($)
  await band.press({ key: 'ts-on' })
  await band.unmount()
  expect(c.prompts).toEqual(['/poom-e2e-branching share'])
  expect(c.tsRuns.some(r => r.startsWith('funnel --bg'))).toBe(false)

  tailnet.serve = funnelOn(3182)
  await $.command.run({ command: 'branching', args: 'refresh', ...RUN })
  const shared = await openDetails($)
  await shared.press({ key: 'ts-off' })
  await shared.unmount()
  expect(c.prompts).toEqual(['/poom-e2e-branching share', '/poom-e2e-branching unshare'])
  expect(c.tsRuns).not.toContain('funnel reset')
})

const FEATURES = { options: { featuresDir: '/fx/', featurePrompt: '/poom-e2e-branching feature' } }
const STATUS = (states: Record<string, string>) =>
  JSON.stringify({
    repo: 'HROS',
    branchRef: 'newref',
    at: NOW,
    features: [
      { name: 'sms', label: 'SMS (ClickSend)', state: states.sms ?? 'off', outside: true },
      { name: 'aiGateway', label: 'AI Gateway', state: states.aiGateway ?? 'on', outside: false },
    ],
  })

test('features: a row per feature from the launcher file; a switch hands the change to Claude, asking first for outside ones', FEATURES, async ($, on) => {
  const files: Record<string, string> = { '/fx/newref.json': STATUS({}) }
  const reads: string[] = []
  on('fs.read', (_, e) => {
    reads.push(e.path)
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  await start($)
  const band = await openDetails($)
  expect(reads).toContain('/fx/newref.json')
  expect((await band.find({ type: 'Text', text: /Features/ }))?.text).toBe('Features')
  expect((await band.find({ type: 'Text', text: /ClickSend/ }))?.text).toBe('SMS (ClickSend)')
  expect((await band.find({ type: 'Text', text: /reaches people outside/ }))?.text).toBe('off · reaches people outside')
  // A cost-only feature switches without asking.
  await band.press({ key: 'feat-aiGateway' })
  expect(c.prompts).toEqual(['/poom-e2e-branching feature aiGateway off'])
  expect(c.asked).toEqual([])
  await band.unmount()

  // Until the file says so, the row waits.
  const waiting = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await waiting.find({ type: 'Text', text: /switching/ }))?.text).toBe('switching off…')
  await waiting.unmount()
  files['/fx/newref.json'] = STATUS({ aiGateway: 'off' })
  // Closing and opening the details looks again, as the 5 s timer does while they stay open.
  const hint = await $.ui.mount({ ...HINT, surface: 'desktop' })
  await hint.press({ key: 'chip' })
  await hint.press({ key: 'chip' })
  await hint.unmount()
  const done = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await done.find({ type: 'Text', text: /^off$/ }))?.text).toBe('off')
  expect(await done.find({ type: 'Text', text: /switching/ })).toBeUndefined()

  // An outside feature asks first; cancelled, nothing goes to Claude.
  c.answer('Cancel')
  await done.press({ key: 'feat-sms' })
  expect(c.asked.at(-1)).toContain('can reach real people')
  expect(c.prompts).toEqual(['/poom-e2e-branching feature aiGateway off'])
  // Said yes: it goes, marked confirmed so Claude doesn't ask again.
  c.answer('Turn on SMS (ClickSend)')
  await done.press({ key: 'feat-sms' })
  expect(c.prompts.at(-1)).toBe('/poom-e2e-branching feature sms on confirmed')
  await done.unmount()
})

test('features: no featuresDir setting, no feature rows and no file reads', async ($, on) => {
  const reads: string[] = []
  on('fs.read', (_, e) => {
    reads.push(e.path)
    throw new Error('ENOENT')
  })
  stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  await start($)
  const band = await openDetails($)
  expect(await band.find({ key: 'feat-aiGateway' })).toBeUndefined()
  expect(reads).toEqual([])
  await band.unmount()
})

test('Start a branch asks Claude in this session', async ($, on) => {
  const c = stubConnector(on, { branches: {} })
  await start($)
  const band = await openDetails($)
  await band.press({ key: 'branch-on' })
  await band.unmount()
  expect(c.prompts).toEqual(['Start a Supabase development branch for testing.'])
  expect(c.deletes()).toEqual([])
})

test('a running branch shows a chip with no name; a click opens the details with Turn off; Hide closes them', async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  await start($)
  expect(await statusOf($)).toBe('Branching: On')
  for (const surface of ['terminal', 'desktop'] as const) {
    const hint = await $.ui.mount({ ...HINT, surface })
    expect((await hint.find({ type: 'Text', text: /Branching on/ }))?.text).toBe('🟢 Branching on')
    expect(await hint.find({ key: 'chip' })).toBeDefined()
    expect(await hint.find({ type: 'Text', text: /e2e-prerelease/ })).toBeUndefined()
    expect(await hint.find({ key: 'off-b-e2e' })).toBeUndefined()
    expect((await hint.find({ type: 'Text', text: /shortcuts/ }))?.text).toBe('? for shortcuts')
    await hint.unmount()

    const closed = await $.ui.mount({ ...BAND, surface })
    expect(await closed.find({ key: 'off-b-e2e' })).toBeUndefined()
    await closed.unmount()

    const band = await openDetails($, surface)
    expect(await band.find({ key: 'off-b-e2e' })).toBeDefined()
    expect((await band.find({ type: 'Text', text: /e2e-prerelease/ }))?.text).toBe('e2e-prerelease on Shop')
    await band.press({ key: 'hide' })
    await band.unmount()
    const after = await $.ui.mount({ ...BAND, surface })
    expect(await after.find({ key: 'off-b-e2e' })).toBeUndefined()
    await after.unmount()
  }
  expect(c.deletes()).toEqual([])
})

test('a failed check reads unknown, never "No branching detected", and stops at the first project', async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: fail('Unauthorized') } })
  await start($)
  expect(await statusOf($)).toBe('Branching: unknown (check failed)')
  expect(c.calls.filter(x => x.tool === 'list_branches').map(x => x.args.project_id)).toEqual(['aaaaaaaaaaaaaaaaaaaa'])
  const hint = await $.ui.mount({ ...HINT, surface: 'desktop' })
  expect((await hint.find({ type: 'Text', text: /ranching/ }))?.text).toBe('🟡 Branching unknown')
  await hint.unmount()
  const ui = await openDetails($)
  expect(await ui.find({ key: 'retry' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /signing in/ }))?.text).toContain('Shop')
  await ui.unmount()
})

test('a connector that cannot list projects reads unknown', async ($, on) => {
  const c = stubConnector(on, { projects: fail('Error: network unreachable'), branches: {} })
  await start($)
  expect(await statusOf($)).toBe('Branching: unknown (check failed)')
})

test('Turn off asks first, naming branch and project, then deletes by id and refreshes', async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  await start($)
  const ui = await openDetails($)
  await ui.press({ key: 'off-b-e2e' })
  await ui.unmount()
  expect(c.asked).toEqual([
    "Delete Supabase branch e2e-prerelease on Shop? This drops the branch database and its data, and can't be undone.",
  ])
  expect(c.deletes()).toEqual([{ branch_id: 'b-e2e' }])
  expect(await statusOf($)).toBe('No branching detected')
})

test('Turn off cancelled deletes nothing', async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  c.answer('Cancel')
  await start($)
  const ui = await openDetails($)
  await ui.press({ key: 'off-b-e2e' })
  await ui.unmount()
  expect(c.asked.length).toBe(1)
  expect(c.deletes()).toEqual([])
  expect(await statusOf($)).toBe('Branching: On')
})

test('while another session holds the lease, this one calls nothing', async ($, on) => {
  const c = stubConnector(
    on,
    { branches: {} },
    {
      lease: { session: 'other-session', until: NOW + 120_000 },
      last: { at: NOW - 70_000, value: { kind: 'none', at: NOW - 70_000 } },
    },
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'branching', args: '', ...RUN })
  expect(c.calls).toEqual([])
  expect(await statusOf($)).toBe('No branching detected')
})

test('age and cost so far come from created_at and the organization rate', async ($, on) => {
  const started = new Date(NOW - 65 * 60_000).toISOString()
  const c = stubConnector(on, {
    branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), { ...E2E, created_at: started }] }) },
    rate: ok({ type: 'branch', recurrence: 'hourly', amount: 0.01344 }),
  })
  await start($)
  expect(await statusOf($)).toBe('Branching: On · 1h 05m · $0.01')
  expect(c.calls.find(x => x.tool === 'get_cost')?.args).toEqual({ type: 'branch', organization_id: 'org1' })
  const hint = await $.ui.mount({ ...HINT, surface: 'desktop' })
  expect((await hint.find({ type: 'Text', text: /Branching on/ }))?.text).toBe('🟢 Branching on · 1h 05m · $0.01')
  await hint.unmount()
  const ui = await openDetails($)
  expect((await ui.find({ type: 'Text', text: /up 1h 05m/ }))?.text).toBe('up 1h 05m · $0.01')
  await ui.unmount()
})

test('the status bar keeps no second copy of the status', async ($, on) => {
  const c = stubConnector(on, { branches: { aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa'), E2E] }) } })
  await start($)
  expect(c.statuses.every(t => t === undefined)).toBe(true)
})
