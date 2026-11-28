# supabase-branching-status

A Claude Code mod that keeps Supabase development branches in sight, so a branch (billed by the hour, $0.01344/h on Pro) is not left running.

- **A chip in the hint line under the chat box**, beside the app's own hints: `🟢 Branching on · 57m · $0.01` (for several, `3 branches · ` first, the oldest age and the total cost), a dim `No branching detected`, or `🟡 Branching unknown`. A failed check never reads as "No branching detected".
- **Click the chip** to open the details above the prompt: each branch with its name and project, how long it has run, what it has cost so far (at the organization's hourly branch price from `get_cost`) and a **Turn off** button, plus **Turn off all N** when there are several, and **Hide**. (The desktop draws the hint line whole, so details there can't wait for a hover.) Turn off asks first, naming the branch and project, then deletes the branch, shows the result as a toast and checks again.
- **`/branching`**: the status with details; `/branching refresh` checks now; `/branching off` deletes every running branch (asks first).

How it checks: through the Supabase connector (`plugin:supabase:supabase`) with the session's own sign-in, so it never runs the `supabase` CLI and never touches the macOS keychain. Every 60 s it lists the projects the connector can see (cached 10 min) and each project's branches, ignoring the default branch. One session polls for all of them (a shared lease in the mod's store); the others show the shared result. After a failed check nobody asks again for 3 minutes unless you run `/branching refresh`.

Covers the organization the Supabase connector is signed into. Needs the Supabase plugin enabled and signed in (`/mcp`).

## Install

At the prompt of a terminal session:

```
/plugin install supabase-branching-status --marketplace lover40x/claude-mod-supabase-branching
```

Answer `y` to add the marketplace, then pick a scope (user is first).

From a shell:

```bash
claude plugin install supabase-branching-status --marketplace lover40x/claude-mod-supabase-branching
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `lover40x/claude-mod-supabase-branching`, then Add plugin.

## Enable or disable

```bash
claude plugin disable supabase-branching-status@supabase-branching-status
```

```bash
claude plugin enable supabase-branching-status@supabase-branching-status
```

A change takes effect in sessions started afterwards.
