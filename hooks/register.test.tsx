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

type Reply = { content: { type: 'text'; text: string }[]; isError: boolean }
const ok = (v: unknown): Reply => ({ content: [{ type: 'text', text: JSON.stringify(v) }], isError: false })
const fail = (text: string): Reply => ({ content: [{ type: 'text', text }], isError: true })

// A stand-in Supabase connector: `branches` per project ref, every call it got in `calls`.
function stubConnector(
  on: On,
  world: { projects?: Reply; branches: Record<string, Reply>; rate?: Reply },
  store: Record<string, unknown> = {},
) {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  const statuses: (string | undefined)[] = []
  const asked: string[] = []
  let answer = 'Delete branch'
  mock.store(on, store)
  mock.clock(on, { now: NOW })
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

test('no non-default branch reads "No branching detected", beside the app hint, with no button', async ($, on) => {
  const c = stubConnector(on, {
    branches: {
      aaaaaaaaaaaaaaaaaaaa: ok({ branches: [MAIN('aaaaaaaaaaaaaaaaaaaa')] }),
      bbbbbbbbbbbbbbbbbbbb: ok({ branches: [MAIN('bbbbbbbbbbbbbbbbbbbb')] }),
    },
  })
  await start($)
  expect(await statusOf($)).toBe('No branching detected')
  const ui = await $.ui.mount({ ...HINT, surface: 'desktop' })
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /No branching/ }))?.text).toBe('🔴 No branching detected')
  expect((await ui.find({ type: 'Text', text: /shortcuts/ }))?.text).toBe('? for shortcuts')
  await ui.unmount()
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
