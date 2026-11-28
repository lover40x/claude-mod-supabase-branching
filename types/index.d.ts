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

declare module 'claude-code' {
  interface PluginState {
    'supabase-branching-status': {
      check: Check
      // Branch ids being deleted right now.
      deleting: string[]
      // The details above the prompt, opened by a click on the chip under the chat box.
      isOpen: boolean
    }
  }
}
