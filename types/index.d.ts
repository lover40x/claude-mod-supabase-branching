// One non-default Supabase branch: billed by the hour while it exists.
export type Branch = {
  id: string
  name: string
  // The parent project.
  project: string
  projectRef: string
  // The branch's own project ref (its database), absent in results stored before v0.12.
  ref?: string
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

// One switchable feature of a branch's dev server (SMS, Lark, AI Gateway …), as its launcher last started it.
export type Feature = {
  name: string
  label: string
  state: string
  // Reaches people outside (messages, posts): starts off, and turning it on asks first.
  outside: boolean
}

// What a branch's launcher wrote to <featuresDir>/<branch ref>.json when it started the server.
export type FeatureStatus = {
  repo: string
  branchRef: string
  at: number
  features: Feature[]
}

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
      // Each running branch's features, by branch ref, read from the featuresDir setting's folder.
      features: Record<string, FeatureStatus>
      // Switches handed to Claude and not yet seen in the status file: "<branch ref>:<name>" → wanted state, and when.
      featureBusy: Record<string, { want: string; at: number }>
      // Branch ids being deleted right now.
      deleting: string[]
      // The details above the prompt, opened by a click on the chip under the chat box.
      isOpen: boolean
    }
  }
}
