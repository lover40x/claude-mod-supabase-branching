// Reading Tailscale's own JSON: `tailscale status --json --peers=false` and `tailscale funnel status --json`.
import type { Share, TailscaleCheck } from '../types'

// The connection: BackendState ("Running" when connected) and this machine's MagicDNS name without the final dot.
export function parseStatus(text: string): { state: string; host: string } {
  const d = JSON.parse(text) as { BackendState?: unknown; Self?: { DNSName?: unknown } }
  const state = typeof d.BackendState === 'string' ? d.BackendState : 'Unknown'
  const host = typeof d.Self?.DNSName === 'string' ? d.Self.DNSName.replace(/\.$/, '') : ''
  return { state, host }
}

type Handler = { Proxy?: unknown; Path?: unknown; Text?: unknown }
type ServeConfig = {
  TCP?: Record<string, { TCPForward?: unknown; HTTPS?: unknown; HTTP?: unknown }>
  Web?: Record<string, { Handlers?: Record<string, Handler> }>
  AllowFunnel?: Record<string, unknown>
}

// Each web handler as a link, and each raw TCP forward; Funnel where AllowFunnel lists its host:port.
export function parseServe(text: string, host: string): Share[] {
  const trimmed = text.trim()
  if (!trimmed || trimmed === '{}' || trimmed === 'null') return []
  const d = JSON.parse(trimmed) as ServeConfig
  const shares: Share[] = []
  for (const [hostPort, web] of Object.entries(d.Web ?? {})) {
    const [name = host, port = '443'] = hostPort.split(':')
    const base = `https://${name}${port === '443' ? '' : `:${port}`}`
    for (const [path, h] of Object.entries(web.Handlers ?? {})) {
      const target = [h.Proxy, h.Path, h.Text].find((x): x is string => typeof x === 'string') ?? ''
      shares.push({ url: path === '/' ? base : `${base}${path}`, target, isPublic: d.AllowFunnel?.[hostPort] === true })
    }
  }
  for (const [port, tcp] of Object.entries(d.TCP ?? {})) {
    if (typeof tcp.TCPForward !== 'string') continue
    shares.push({ url: `tcp://${host}:${port}`, target: tcp.TCPForward, isPublic: d.AllowFunnel?.[`${host}:${port}`] === true })
  }
  return shares
}

// ":3180" from http://127.0.0.1:3180, else the target as it is.
export function targetText(target: string): string {
  const m = /^(?:https?|https\+insecure):\/\/(?:127\.0\.0\.1|localhost)(:\d+)\/?$/.exec(target)
  return m?.[1] ?? target
}

// For /branching: one line.
export function tailscaleText(t: TailscaleCheck): string {
  switch (t.kind) {
    case 'checking':
      return 'Tailscale: checking…'
    case 'missing':
      return 'Tailscale: not installed'
    case 'disconnected':
      return `Tailscale: not connected (${t.state})`
    case 'off':
      return 'Tailscale: connected, sharing nothing'
    case 'on':
      return `Tailscale: ${t.shares.map(s => `${s.isPublic ? 'public' : 'tailnet'} ${s.url} → ${s.target}`).join('; ')}`
    case 'unknown':
      return `Tailscale: unknown (${t.reason})`
  }
}

// A port typed or picked in the ask: 1-65535, else undefined.
export function portOf(answer: string): number | undefined {
  const m = /^\s*:?(\d{1,5})\s*$/.exec(answer)
  const n = m ? Number(m[1]) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined
}
