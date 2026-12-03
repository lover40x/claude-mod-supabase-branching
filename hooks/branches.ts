import type { Branch, Check } from '../types'

export type Project = { ref: string; name: string; org: string }

// One project's branch listing: its non-default branches, or why it could not be read.
export type Listing = { project: Project; branches: Branch[] } | { project: Project; error: string }

// The connector answers `{ projects: [...] }` and `{ branches: [...] }`; a bare list is taken too.
function listOf(text: string, key: string): unknown[] {
  const parsed = JSON.parse(text) as unknown
  const rows = Array.isArray(parsed) ? parsed : (parsed as Record<string, unknown> | null)?.[key]
  if (!Array.isArray(rows)) throw new Error(`the ${key} list was not a list`)
  return rows
}

// The text of an MCP tool result, and whether the server called it an error.
export function resultText(result: { content: readonly unknown[]; isError: boolean }): { text: string; isError: boolean } {
  const text = result.content
    .map(c => (c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : ''))
    .join('\n')
  return { text, isError: result.isError }
}

export function shortError(text: string): string {
  const line = text.split('\n').map(l => l.trim()).find(Boolean) ?? 'unknown error'
  if (/unauthori[sz]ed|sign.?in|not authenticated|401|403/i.test(line)) return 'Supabase connector needs signing in again (/mcp)'
  return line.length > 160 ? `${line.slice(0, 157)}…` : line
}

export function parseProjects(text: string): Project[] {
  const rows = listOf(text, 'projects')
  return rows.map(r => {
    const row = r as Record<string, unknown>
    const ref = String(row.ref ?? row.id ?? '')
    if (!ref) throw new Error('a project without a ref')
    return { ref, name: String(row.name ?? ref), org: String(row.organization_id ?? '') }
  })
}

// The default branch is the project itself, not a billed branch.
export function parseBranches(text: string, project: Project): Branch[] {
  return listOf(text, 'branches')
    .map(r => r as Record<string, unknown>)
    .filter(r => r.is_default !== true)
    .map(r => ({
      id: String(r.id ?? r.name),
      name: String(r.name ?? r.id),
      project: project.name,
      projectRef: project.ref,
      ...(typeof r.project_ref === 'string' && r.project_ref !== project.ref ? { ref: r.project_ref } : {}),
      status: String(r.status ?? ''),
      ...(typeof r.created_at === 'string' ? { createdAt: r.created_at } : {}),
    }))
}

export function summarize(listings: readonly Listing[], at: number): Check {
  const branches = listings.flatMap(l => ('branches' in l ? l.branches : []))
  const failed = listings.filter((l): l is Extract<Listing, { error: string }> => 'error' in l)
  if (branches.length) return { kind: 'on', at, branches, unchecked: failed.map(f => f.project.name) }
  if (failed.length) {
    const names = failed.map(f => f.project.name)
    return { kind: 'unknown', at, reason: `couldn't check ${names.join(', ')}: ${failed[0]?.error ?? 'unknown error'}` }
  }
  return { kind: 'none', at }
}

// "preview on Shop; feature-a, feature-b on Warehouse"
export function describe(branches: readonly Branch[]): string {
  const byProject = new Map<string, string[]>()
  for (const b of branches) byProject.set(b.project, [...(byProject.get(b.project) ?? []), b.name])
  return [...byProject].map(([project, names]) => `${names.join(', ')} on ${project}`).join('; ')
}

// How long a branch has run, at `now` (ms); undefined when its start is not known.
export function ageMs(b: Branch, now: number): number | undefined {
  const start = b.createdAt ? Date.parse(b.createdAt) : NaN
  return Number.isFinite(start) ? Math.max(0, now - start) : undefined
}

// "12m", "3h 05m", "4d 2h"
export function ageText(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export function moneyText(usd: number): string {
  return `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`
}

// What the branch has cost so far at the hourly rate; undefined when its age or the rate is not known.
export function costSoFar(b: Branch, now: number, ratePerHour: number | undefined): number | undefined {
  const ms = ageMs(b, now)
  return ms === undefined || ratePerHour === undefined ? undefined : (ms / 3_600_000) * ratePerHour
}

// The chip: "57m · $0.01" for one branch, "3 branches · 4d 2h · $3.20" for several (the oldest age, the total cost).
// Names stay out: they show on hover and in /branching.
export function summaryLine(branches: readonly Branch[], now: number, ratePerHour: number | undefined): string {
  const ages = branches.map(b => ageMs(b, now)).filter((x): x is number => x !== undefined)
  const costs = branches.map(b => costSoFar(b, now, ratePerHour))
  const total = costs.every(c => c !== undefined) ? costs.reduce<number>((t, c) => t + (c ?? 0), 0) : undefined
  const parts = [
    branches.length > 1 ? `${branches.length} branches` : undefined,
    ages.length ? ageText(Math.max(...ages)) : undefined,
    total === undefined ? undefined : moneyText(total),
  ]
  return parts.filter(Boolean).join(' · ')
}

export function statusText(check: Check, now: number = check.kind === 'checking' ? 0 : check.at): string {
  switch (check.kind) {
    case 'checking':
      return 'Branching: checking…'
    case 'none':
      return 'No branching detected'
    case 'on':
      return [
        'Branching: On',
        summaryLine(check.branches, now, check.ratePerHour),
        check.unchecked.length ? `${check.unchecked.length} unchecked` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    case 'unknown':
      return 'Branching: unknown (check failed)'
  }
}

export function confirmQuestion(branches: readonly Branch[]): string {
  const [only] = branches
  const what = branches.length === 1 && only ? `branch ${only.name} on ${only.project}` : `${branches.length} branches: ${describe(branches)}`
  return `Delete Supabase ${what}? This drops the branch database and its data, and can't be undone.`
}

export function confirmLabel(branches: readonly Branch[]): string {
  return branches.length === 1 ? 'Delete branch' : `Delete ${branches.length} branches`
}
