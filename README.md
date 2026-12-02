# pi-idle-compact

> **Disclaimer:** This extension is vibe coded for personal use. Use at your own risk.

Compact a [Pi](https://pi.dev) session once it has been idle after a long run, so you
continue the next morning with a slim context.

## Why

- Overnight runs leave a large context behind. Once the prompt cache has expired, the
  next request re-reads all of it uncached; a compacted session starts small instead.
- Waiting just under the cache TTL keeps the option to continue with the full, still
  cached context if you come back early. The summary request itself never uses the
  cache (Pi sends it with caching disabled), so its cost doesn't depend on timing.
- Pi's automatic compaction only triggers near the context limit.

## Usage

While the agent is running (or idle), type:

```text
/idle-compact
```

- Arms a **one-shot** compaction. Run it again to disarm.
- The wait starts when the run fully settles (retries, queued follow-ups done):
  **57 min** by default, **28 min** for providers starting with `openai` (shorter
  prompt-cache TTL). The model is checked when the wait starts. 57 min assumes
  one-hour cache retention (`PI_CACHE_RETENTION=long`).
- Any new run resets the wait. Subagents run inside the parent's tool call, so they
  keep Pi busy too.
- When the timer fires, Pi must be idle with no queued messages; otherwise it stays
  armed and waits for the next settled run.
- Footer status: `compact when idle` while running, `compact @ HH:MM` while waiting.
- Sending a message during the wait (you came back) disarms it, so it won't compact
  later in your day. Messages sent while the run is still going don't count.
- Quit, reload, session switch, or a manual `/compact` disarms it too.

Timings are constants at the top of `index.ts`.

## Installation

Requires **Pi 1.7.0+** and **Node.js 22.19+**.

```sh
pi install git:github.com/shardrunner/pi-idle-compact
```

Run `/reload` in open Pi sessions. Update with `pi update --extensions`.
For local development, install a checkout instead
(`pi install /absolute/path/to/pi-idle-compact`) or try it once with `pi -e ./index.ts`.
No runtime dependencies, no build step.

## Development

```sh
npm ci --ignore-scripts
npm run check
npm pack --dry-run
```

`check` runs strict TypeScript checking against Pi 1.7.0 types.

## License

[MIT](LICENSE) © 2026 Michael Brunner
