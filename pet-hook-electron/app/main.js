// Electron daemon: one transparent, frameless, always-on-top BrowserWindow
// that swaps between the four animations based on commands received over a
// Unix socket / named pipe. The renderer handles per-frame display + drag +
// long-press detection; main owns the window position, lifecycle and timing.

const { app, BrowserWindow, ipcMain, screen } = require('electron');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const PLUGIN_ROOT = path.resolve(__dirname, '..');

// Config lives inside the plugin package itself — it ships with the install,
// is version-controlled, and never touches user-global state.
const CONFIG_PATH = path.join(PLUGIN_ROOT, 'config.json');

// ~/.anycompanion/ is reserved for runtime-only artifacts (socket, pid, log)
// — the kind of files that genuinely belong outside the package because they
// describe a live process, not configuration.
const STATE_DIR = path.join(os.homedir(), '.anycompanion');
fs.mkdirSync(STATE_DIR, { recursive: true });
const PID_PATH = path.join(STATE_DIR, 'companion-electron.pid');
const IPC_PATH = process.platform === 'win32'
  ? '\\\\.\\pipe\\anycompanion-electron'
  : path.join(STATE_DIR, 'companion-electron.sock');
// Resources live inside this package, organised as resources/<companion>/<mode>.<ext>.
const RESOURCES = path.join(PLUGIN_ROOT, 'resources');

const DEFAULT_CONFIG = {
  enabled: true,
  companion: 'capybara',                // resources/<companion>/<mode>.<ext>
  persistent: true,                     // false → animations play once, then hide
  oneshot_dwell_ms: 5000,               // dwell time per animation in one-shot mode
  day_start: 8,
  day_end: 18,
  stop_dwell_ms: 5000,
  long_press_ms: 1200,
  max_size: 160,
  // Auto-exit when no IPC traffic (hook pings or commands) has arrived for
  // this many ms — covers the "plugin disabled in SemaClaw UI" case where
  // hooks stop firing but the daemon would otherwise linger forever.
  // Set to 0 to disable.
  idle_exit_ms: 30 * 60 * 1000,
};

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    // Legacy alias: `pet` was the original field name. Accept it so existing
    // configs keep working; `companion` wins when both are present.
    if (cfg.pet && !cfg.companion) cfg.companion = cfg.pet;
    return { ...DEFAULT_CONFIG, ...cfg };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

// --- GPU log noise suppression ---------------------------------------------
// On some Macs, Electron's ANGLE GL backend fails an internal
// `eglQueryDeviceAttribEXT` query and logs a benign `ERROR:gl_display.cc`
// line ~20×/second. It's harmless (the companion still renders), but the
// daemon's stdout/stderr is appended to ~/.anycompanion/companion-electron.log
// forever (see cli/companion.js), so the file grows without bound (observed
// at 140M+). Raise Chromium's log level to FATAL so this driver chatter
// never reaches the log. Must be set before app is ready.
app.commandLine.appendSwitch('log-level', '3');

// --- single-instance enforcement -------------------------------------------
// Give the app a unique identity so the single-instance lock key (derived
// from app name / userData path) doesn't collide with other Electron-based
// apps on the system that share the default `com.github.Electron` bundle.
app.setName('anycompanion');
app.setPath('userData', path.join(STATE_DIR, 'electron-userdata'));

// If another AnyCompanion daemon is alive, just exit so the CLI's existing
// "send-command-or-spawn" race resolves cleanly.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  return;
}

let win = null;
let transitionTimer = null;
let idleTimer = null;
// Tracks the last mode actually rendered, so `refresh` (used after the user
// switches via `companion use <name>`) can repaint the same mode from the new
// folder without forcing them to re-trigger a hook event.
let lastMode = null;
// Commands that arrive on the socket before the renderer has finished loading
// would call webContents.send() too early. Queue them and replay once ready.
let rendererReady = false;
let pendingCommand = null;

// Priority: animated formats with 8-bit alpha first (webp/apng), then gif's
// 1-bit alpha, then static fallbacks. Chromium's <img> handles all of these
// natively, including animated webp/apng/gif.
const RESOURCE_EXTS = ['webp', 'apng', 'png', 'gif', 'jpg', 'jpeg'];

// Look up resources/<companion>/<mode>.<ext>. The companion folder is read
// live from config so `companion use <name>` takes effect on the very next
// setMode call, without needing to restart the daemon.
function resolveResource(mode) {
  const name = (loadConfig().companion || 'dog').replace(/[^A-Za-z0-9_-]/g, '');
  const dir = path.join(RESOURCES, name);
  for (const ext of RESOURCE_EXTS) {
    const p = path.join(dir, `${mode}.${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function dayOrNight() {
  const cfg = loadConfig();
  const h = new Date().getHours();
  return (h >= cfg.day_start && h < cfg.day_end) ? 'idle' : 'sleep';
}

function clearTransition() {
  if (transitionTimer) { clearTimeout(transitionTimer); transitionTimer = null; }
}

// Reset on every IPC interaction — including `ping`, which the CLI sends on
// every hook event to check liveness. If the plugin is disabled in the
// SemaClaw UI, hooks (and their pings) stop, this timer fires, and the
// daemon shuts itself down cleanly instead of lingering as a zombie.
function armIdleTimer() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const ms = loadConfig().idle_exit_ms;
  if (!ms || ms <= 0) return;
  idleTimer = setTimeout(() => {
    console.error(`[companion] idle for ${ms}ms — shutting down`);
    cleanupAndExit();
  }, ms);
}

function setMode(mode) {
  clearTransition();
  const file = resolveResource(mode);
  if (!file) {
    const name = (loadConfig().companion || 'dog');
    console.error(
      `[companion] missing resource for "${mode}" in "${name}": tried ` +
      RESOURCE_EXTS.map(e => `${mode}.${e}`).join(', ') +
      ` in ${path.join(RESOURCES, name)}`
    );
    return;
  }
  lastMode = mode;
  if (!win || win.isDestroyed()) return;
  // Resize the window if config.max_size has changed since the daemon booted,
  // so users can tweak the companion's size without `kill`+respawn. The CSS
  // inside the renderer would already shrink the <img>, but the window's
  // outer frame would still crop a larger image — keep the two in sync.
  const cfg = loadConfig();
  const desired = cfg.max_size + 20;
  const bounds = win.getBounds();
  if (bounds.width !== desired || bounds.height !== desired) {
    win.setBounds({ x: bounds.x, y: bounds.y, width: desired, height: desired });
  }
  // showInactive avoids stealing the user's keyboard focus when the companion
  // pops up from a hook event mid-typing.
  if (!win.isVisible()) win.showInactive();
  // pathToFileURL handles Windows drive letters and backslashes correctly
  // (gives `file:///C:/...`); naive string concat would produce malformed URLs.
  win.webContents.send('set-mode', {
    mode,
    url: pathToFileURL(file).href,
    max_size: cfg.max_size,
  });
  // One-shot mode: hide the window after a fixed dwell. <img> can't tell us
  // when an animated GIF/WebP completes a loop, so we approximate by time.
  // Bump `oneshot_dwell_ms` if your animations are longer than the default.
  if (cfg.persistent === false) {
    transitionTimer = setTimeout(() => {
      if (win && !win.isDestroyed()) win.hide();
      transitionTimer = null;
    }, cfg.oneshot_dwell_ms);
  }
}

function showStopThenRest() {
  const cfg = loadConfig();
  setMode('stop');
  // In one-shot mode `setMode('stop')` armed an auto-hide that would fire
  // before the idle/sleep transition gets a chance — cancel it so we can run
  // the full chain (stop → idle/sleep → hide). The hide gets re-armed by
  // the second `setMode` call inside the timeout.
  clearTransition();
  transitionTimer = setTimeout(() => setMode(dayOrNight()), cfg.stop_dwell_ms);
}

function handleCommand(raw) {
  const parts = raw.trim().split(/\s+/);
  if (!parts.length) return;
  const [op, arg] = parts;
  // Any IPC interaction counts as "the plugin is alive" — reset the idle
  // watchdog. ping is included on purpose: hooks ping every event.
  armIdleTimer();
  if (op === 'ping') return;
  // Defer mode-changing commands until the renderer is ready. Only the most
  // recent pending command matters — if `working` and then `idle` arrive
  // before load completes, the user only cares about the last one.
  if (op === 'show' && !rendererReady) {
    pendingCommand = raw;
    return;
  }
  switch (op) {
    case 'show': {
      const cfg = loadConfig();
      if (!cfg.enabled) return;
      if (arg === 'stop-then-rest') return showStopThenRest();
      if (['working', 'idle', 'sleep', 'stop'].includes(arg)) return setMode(arg);
      return;
    }
    case 'hide':
      clearTransition();
      if (win && !win.isDestroyed()) win.hide();
      return;
    case 'refresh':
      // re-render whatever's currently showing — used after `companion use <name>`
      if (lastMode) setMode(lastMode);
      return;
    case 'quit':
      cleanupAndExit();
      return;
  }
}

// --- IPC server (Unix socket / named pipe) ---------------------------------
let ipcServer = null;

function startIpcServer() {
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(IPC_PATH); } catch {}
  }
  ipcServer = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (d) => { buf += d.toString('utf8'); });
    conn.on('end', () => handleCommand(buf));
    conn.on('error', () => {});
    setTimeout(() => conn.destroy(), 2000);
  });
  ipcServer.listen(IPC_PATH);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(IPC_PATH, 0o600); } catch {}
  }
}

function cleanupAndExit() {
  clearTransition();
  try { if (ipcServer) ipcServer.close(); } catch {}
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(IPC_PATH); } catch {}
  }
  try { fs.unlinkSync(PID_PATH); } catch {}
  app.quit();
}

// --- window + lifecycle ----------------------------------------------------

function createWindow() {
  const cfg = loadConfig();
  const size = cfg.max_size + 20;
  const { workArea } = screen.getPrimaryDisplay();
  const x = Math.max(0, workArea.x + workArea.width - size - 40);
  const y = Math.max(0, workArea.y + workArea.height - size - 40);

  win = new BrowserWindow({
    width: size,
    height: size,
    x, y,
    show: false,                        // stay invisible until first setMode
    transparent: true,
    frame: false,
    hasShadow: false,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    // `focusable: true` is needed on macOS so the window receives mouse
    // events (drag/long-press). We still avoid stealing the user's keyboard
    // focus by using showInactive() / never calling focus().
    focusable: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // 'screen-saver' level beats fullscreen apps; 'floating' does not.
  win.setAlwaysOnTop(true, 'screen-saver');
  // Follow the user across macOS Spaces and into fullscreen apps. On other
  // platforms `setVisibleOnAllWorkspaces` is a no-op, which is fine.
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch {}
  win.loadFile(path.join(__dirname, 'renderer.html'));

  // When the renderer finishes loading, drain any command that arrived during
  // the load. If no command arrived (rare — daemon is only spawned in
  // response to a hook), we stay hidden until something does.
  win.webContents.once('did-finish-load', () => {
    rendererReady = true;
    if (pendingCommand) {
      const c = pendingCommand;
      pendingCommand = null;
      handleCommand(c);
    }
  });
}

// IPC from renderer -----------------------------------------------------------
ipcMain.on('drag-move', (_e, { dx, dy }) => {
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  win.setPosition(x + dx, y + dy);
});

ipcMain.on('long-press-hide', () => {
  clearTransition();
  if (win && !win.isDestroyed()) win.hide();
});

// boot -----------------------------------------------------------------------
app.whenReady().then(() => {
  fs.writeFileSync(PID_PATH, String(process.pid));
  startIpcServer();
  createWindow();
  armIdleTimer();
});

app.on('window-all-closed', (e) => {
  // Don't quit on window close — we stay resident until told to quit so the
  // next hook event can re-show without re-spawning Electron.
  e.preventDefault?.();
});

process.on('SIGTERM', cleanupAndExit);
process.on('SIGINT', cleanupAndExit);
process.on('exit', () => {
  try { fs.unlinkSync(PID_PATH); } catch {}
});
