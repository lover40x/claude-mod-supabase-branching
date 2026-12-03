# supabase-branching-status

A Claude Code mod that keeps Supabase development branches in sight, so a branch (billed by the hour, $0.01344/h on Pro) is not left running. Since 0.8 it also shows whether this machine is sharing a port through Tailscale (Funnel or Serve), so a public test link isn't left open either.

- **A chip in the hint line under the chat box**, beside the app's own hints, e.g. `🟢 Branching on · 57m · $0.01`. Its colour follows branching alone: 🟢 a branch is running, 🔴 none (`No branching`), 🟡 the check failed (`Branching unknown`). For several branches, `3 branches · ` comes first, then the oldest age and the total cost. A failed check never reads as "No branching". While Tailscale shares a port the chip ends in `· 🌐 On` (e.g. `🟢 Branching on · 41m · $0.01 · 🌐 On`); when it doesn't, the chip says nothing of it. Tailscale's switch is a row under **Features** in the details.
- **Click the chip** to open the details above the prompt:
  - **Supabase:** each branch with its name and project, how long it has run, what it has cost so far (at the organization's hourly branch price from `get_cost`) and a **Turn off** button, plus **Turn off all N** when there are several. Turn off asks first, naming the branch and project, then deletes the branch, shows the result as a toast and checks again. With no branch, **Start a branch** asks Claude in the session to start one, since that needs a project and a name.
  - **Features:** what runs beside the branch, each with its own switch. First the dev server's features (SMS, Lark, AI Gateway …) when the `featuresDir` setting is on: each on or off, with **Turn on** / **Turn off**; one that reaches people outside says so, and turning it on asks first. The row says `switching…` until the server has restarted with the change. Then **Tailscale**: each share with its link and what it forwards to, and **Stop sharing** (`tailscale funnel reset`). Not sharing: **Share a port**, which asks which local port first (anyone with the link can open it) and runs `tailscale funnel --bg <port>`.
  - **Hide.** The desktop draws the hint line whole, so details there can't wait for a hover.
- **`/branching`**: the status with details, Tailscale's last; `/branching refresh` checks both now; `/branching off` deletes every running branch (asks first).

## Settings

Optional settings (asked at install, or under the plugin's config). The main ones:

- **`startPrompt`**: what **Start a branch** hands to Claude. Default: `Start a Supabase development branch for testing.` Text starting with `/` runs that slash command or skill as if typed, e.g. `/my-branch-skill start`, so your own steps run (fetch main, migrations, dev server).
- **`stopPrompt`**: empty by default, so **Turn off** deletes the branch through the connector. When set (e.g. `/my-branch-skill stop`), **Turn off** asks first, then hands the teardown to Claude instead, so your skill can also stop its dev server and remove local keys.
- **`keyCommand`**, **`keyCwd`**, **`keyLabel`**, **`keyDonePrompt`**: a key button on a running branch that runs your command as you (e.g. a script that adds a secret to the branch's env file), then tells Claude. **`keyNeedsFile`** (e.g. `.scratch/branch.env`) makes the button show `waiting for branch keys…` until that file exists, since a branch shows up running minutes before your start step has written its keys.
- **`featuresDir`**, **`featurePrompt`**: feature switches. Your launcher writes `<featuresDir>/<branch ref>.json` when it starts the branch's dev server: `{"repo", "branchRef", "at", "features": [{"name", "label", "state", "outside"}]}` (names and states, never a secret). The details show a row per feature; a switch sends `<featurePrompt> <name> <on|off>` to Claude (plus `confirmed` when you already said yes to an outside one), whose skill saves the choice and restarts the server.

Tailscale is read from the local CLI (`tailscale status --json`, `tailscale funnel status --json`) every 20 s in each session. "On" means sharing something, not merely connected.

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
