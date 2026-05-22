# companion-hook-electron

Cross-platform Electron variant of [`companion-hook`](../companion-hook). Same
behavior, no Python / Tk dependency — the price is ~150 MB of Electron in
`node_modules`.

A "companion" here is whatever you want on screen while you work: a pet, a
mascot, an idol, an avatar of a historical figure (Einstein muttering at you
while you debug, why not). The plugin just plays the right GIF / WebP / APNG
on the right hook event — the *who* is up to you.

## When to choose this over `companion-hook`

| Need | Use |
|------|-----|
| Lightest possible install, you already have a Tk-capable Python | `companion-hook` |
| "It just works" on Mac, Windows, Linux without any Python | **`companion-hook-electron`** |
| Sharper / 8-bit-alpha rendering (animated WebP / APNG) | **`companion-hook-electron`** |
| You want to switch between multiple companions (dog / cat / capybara / Einstein …) | **`companion-hook-electron`** |

Pick one — don't enable both at the same time (they would each spawn their own
floating window on every hook event).

## What it does

| Event | Companion state |
|-------|-----------------|
| `UserPromptSubmit` | `working` animation |
| `Stop`, 08:00–17:59 | `stop` → 5 s → `idle` |
| `Stop`, 18:00–07:59 | `stop` → 5 s → `sleep` |

Drag the companion anywhere; long-press 1.2 s (without moving) to hide until
the next event. Master switch: `node cli/companion.js off` / `on`.

The window is `screen-saver`-level always-on-top and visible on all macOS
Spaces / over fullscreen apps, so the companion follows you across desktops.

## Install

```bash
cd companion-hook-electron
npm install                 # pulls electron (~150 MB into node_modules/)
```

That's it. The hooks already point at `cli/companion.js`, which resolves the
Electron binary from `./node_modules/electron`.

If you forget to run `npm install`, the first hook event will detect it, kick
off the install in the background (logged to
`~/.anycompanion/companion-electron.log`), and the companion will appear from
the *second* event onward.

### Cross-platform support

| Platform | Status | Notes |
|----------|--------|-------|
| macOS (Intel + Apple Silicon) | ✅ | Native window transparency, multi-Space follow |
| Windows 10/11 (x64 + arm64) | ✅ | Native transparency; named-pipe IPC |
| Linux (X11 / most compositors) | ✅ | Transparency depends on the compositor; some Wayland setups don't honor `transparent: true` |

## Multiple companions

Each companion is just a folder under `resources/`:

```
companion-hook-electron/resources/
├── capybara/        
│   ├── working.gif
│   ├── idle.gif
│   ├── sleep.gif
│   └── stop.gif
├── dog/
│   └── …
├── cat/
│   └── …
└── einstein/         ← drop your own here
    └── …
```

Active companion is `config.companion`. Switch:

```bash
node cli/companion.js list              # available companions + asset coverage
node cli/companion.js use capybara      # switches + refreshes the live daemon
```

To add a new companion:

1. `mkdir resources/<name>`
2. Drop in `working`, `idle`, `sleep`, `stop` assets (any of `.webp`, `.apng`,
   `.png`, `.gif`, `.jpg`)
3. `node cli/companion.js use <name>`

### Supported image formats

`<mode>` resolves in this priority (first hit wins):

```
<mode>.webp  →  <mode>.apng  →  <mode>.png  →  <mode>.gif  →  <mode>.jpg
```

WebP and APNG have 8-bit alpha (smooth edges); GIF has only 1-bit alpha
(visible jaggies on contrasting backgrounds). Chromium's `<img>` natively
animates all three. See the sibling [`video2gif`](../video2gif) skill for
generating these from a source video.

## CLI reference

```bash
node cli/companion.js status              # enabled + active companion + running
node cli/companion.js list                # list available companions / asset coverage
node cli/companion.js use <name>          # switch active companion (writes config.companion)
node cli/companion.js show working        # force working
node cli/companion.js show stop-then-rest # stop then idle/sleep by time-of-day
node cli/companion.js hide                # hide until next event
node cli/companion.js on                  # master switch on
node cli/companion.js off                 # master switch off (silences hooks)
node cli/companion.js kill                # terminate the daemon
```

## Config

`companion-hook-electron/config.json` — **inside the package**. Travels with
the install, version-controlled, no user-global state:

```json
{
  "enabled": true,
  "companion": "capybara",
  "persistent": true,
  "oneshot_dwell_ms": 5000,
  "day_start": 8,
  "day_end": 18,
  "stop_dwell_ms": 5000,
  "long_press_ms": 1200,
  "max_size": 160
}
```

| Field | Meaning |
|---|---|
| `enabled` | Master switch. When `false`, hook events become no-ops. |
| `companion` | Folder name under `resources/`. |
| `persistent` | `true` (default): animations loop until the next event. `false`: each animation auto-hides after `oneshot_dwell_ms`. The `Stop`-to-`idle`/`sleep` chain still runs, so `Stop` in one-shot mode plays *stop* for `stop_dwell_ms`, then *idle*/*sleep* for `oneshot_dwell_ms`, then hides. |
| `oneshot_dwell_ms` | Only used when `persistent: false`. How long each animation stays visible before auto-hide. The browser `<img>` can't tell us when an animated loop completes, so this is a time-based approximation — bump it for longer assets. |
| `day_start` / `day_end` | Daytime window (hour, 24h). Outside this, `Stop` resolves to `sleep` instead of `idle`. |
| `stop_dwell_ms` | How long `stop` plays before transitioning to `idle`/`sleep` (applies in both persistent and one-shot mode). |
| `long_press_ms` | Press-and-hold threshold for the hide gesture. |
| `max_size` | Cap on the companion's longest side, in px. Re-applied live on every state change — no daemon restart needed. |

The daemon re-reads this file on every state change, so direct edits or
`companion use` take effect immediately.

### Legacy field name

`pet` is still accepted as a synonym for `companion` for backward
compatibility with older configs. If both are present, `companion` wins. On
the next `companion use`, the file self-normalizes (`pet` is dropped, only
`companion` is kept).

## Runtime artifacts (in `~/.anycompanion/`)

Pure process state, not configuration. Safe to delete; the daemon recreates
what it needs on next spawn.

- `companion-electron.sock` — control socket (Windows: named pipe
  `\\.\pipe\anycompanion-electron`)
- `companion-electron.pid` — daemon pid
- `companion-electron.log` — daemon stdout/stderr

## Layout

```
companion-hook-electron/
├── .semaclaw-plugin/plugin.json
├── package.json                # electron devDependency
├── config.json                 # package-internal config (see above)
├── hooks/
│   ├── hooks.json              # UserPromptSubmit + Stop, both async
│   ├── on-user-prompt.js       # detached: node cli/companion.js show working
│   └── on-stop.js              # detached: node cli/companion.js show stop-then-rest
├── cli/companion.js            # CLI + IPC client + daemon spawner + auto npm install
├── app/
│   ├── main.js                 # Electron main process: window + IPC server
│   ├── preload.js              # contextBridge surface
│   └── renderer.html           # animation render + drag + long-press in renderer
└── resources/
    ├── dog/                    # working / idle / sleep / stop assets
    ├── capybara/
    └── cat/
```
