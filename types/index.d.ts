// One non-default Supabase branch: billed by the hour while it exists.
export type Branch = {
  id: string
  name: string
  // The parent project.
  project: string
  projectRef: string
  status: string
  // When the branch was made (ISO); absent in results stored by v0.1/v0.2.
  createdAt?: string
}

// What the last check found. `unknown` is any check that could not see every project, so a failure never reads as
// "No branching detected".
export type Check =
  | { kind: 'checking' }
  | { kind: 'none'; at: number }
  // `ratePerHour`: the organization's branch price in USD, absent until fetched.
  | { kind: 'on'; at: number; branches: Branch[]; unchecked: string[]; ratePerHour?: number }
  | { kind: 'unknown'; at: number; reason: string }

// One thing this Mac shares through Tailscale: Funnel (public) or Serve (tailnet only).
export type Share = {
  // https://<machine>.<tailnet>.ts.net[:port][/path]
  url: string
  // What it forwards to, e.g. http://127.0.0.1:3180
  target: string
  // Funnel: anyone with the link; else only the tailnet.
  isPublic: boolean
}

// What the last look at Tailscale found. "On" means sharing something, not merely connected.
export type TailscaleCheck =
  | { kind: 'checking' }
  // No tailscale CLI on this machine: the chip leaves Tailscale out.
  | { kind: 'missing'; at: number }
  // Installed but not connected (Stopped, NeedsLogin …).
  | { kind: 'disconnected'; at: number; state: string }
  | { kind: 'off'; at: number; host: string }
  | { kind: 'on'; at: number; host: string; shares: Share[] }
  | { kind: 'unknown'; at: number; reason: string }

declare module 'claude-code' {
  interface PluginState {
    'supabase-branching-status': {
      check: Check
      tailscale: TailscaleCheck
      // A Tailscale switch is running.
      tailscaleBusy: boolean
      // The key command is running.
      keyBusy: boolean
      // The keyNeedsFile setting's file exists, so the key command can run.
      keyReady: boolean
      // Branch ids being deleted right now.
      deleting: string[]
      // The details above the prompt, opened by a click on the chip under the chat box.
      isOpen: boolean
    }
  }
}
