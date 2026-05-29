#!/usr/bin/env node
// AnyCompanion (Electron variant) — CLI entry.
//
// Sub-commands:
//   show working | idle | sleep | stop | stop-then-rest
//   list                       list available companions and asset coverage
//   use <name>                 switch active companion (writes config.companion)
//   hide                       hide window until next event
//   on / off                   master switch (writes config.enabled)
//   kill                       terminate the daemon
//   status                     print enabled + active companion + running
//
// Daemon side is `electron app/main.js`; CLI is plain Node and talks to it
// over a Unix-domain socket (macOS/Linux) or a Windows named pipe.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const MAIN_JS = path.join(PLUGIN_ROOT, 'app', 'main.js');

// Config lives inside the package — version-controlled, no user-global state.
const CONFIG_PATH = path.join(PLUGIN_ROOT, 'config.json');

// ~/.anycompanion/ holds only ephemeral runtime artifacts (socket, pid, log).
const STATE_DIR = path.join(os.homedir(), '.anycompanion');
fs.mkdirSync(STATE_DIR, { recursive: true });
const PID_PATH = path.join(STATE_DIR, 'companion-electron.pid');
const LOG_PATH = path.join(STATE_DIR, 'companion-electron.log');
// Bound the daemon log as a fallback: even with GPU-noise suppression in
// app/main.js, a future regression (or any other chatty error) shouldn't be
// able to balloon this file again — we once observed it hit 140M+. Before
// each spawn we rotate the log to a single `.old` backup once it crosses the
// cap, so on-disk usage stays bounded at ~2× LOG_MAX_BYTES. This is checked
// at spawn time (the fd is held open for a daemon's whole run), which suffices
// because the daemon is restarted across idle-exit, reboots and hook gaps.
const LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
const IPC_PATH = process.platform === 'win32'
  ? '\\\\.\\pipe\\anycompanion-electron'
  : path.join(STATE_DIR, 'companion-electron.sock');

const DEFAULT_CONFIG = {
  enabled: true,
  companion: 'capybara',
  persistent: true,
  oneshot_dwell_ms: 5000,
  day_start: 8,
  day_end: 18,
  stop_dwell_ms: 5000,
  long_press_ms: 1200,
  max_size: 160,
};

const RESOURCES_DIR = path.join(PLUGIN_ROOT, 'resources');
const RESOURCE_EXTS = ['webp', 'apng', 'png', 'gif', 'jpg', 'jpeg'];

function listCompanions() {
  if (!fs.existsSync(RESOURCES_DIR)) return [];
  return fs.readdirSync(RESOURCES_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => d.name);
}

function companionAssetCount(name) {
  const dir = path.join(RESOURCES_DIR, name);
  if (!fs.existsSync(dir)) return {};
  const counts = {};
  for (const mode of ['working', 'idle', 'sleep', 'stop']) {
    for (const ext of RESOURCE_EXTS) {
      if (fs.existsSync(path.join(dir, `${mode}.${ext}`))) {
        counts[mode] = ext;
        break;
      }
    }
  }
  return counts;
}

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    // Legacy alias: accept `pet` as a synonym for `companion` so older
    // configs keep working. `companion` wins when both are present.
    if (cfg.pet && !cfg.companion) cfg.companion = cfg.pet;
    return { ...DEFAULT_CONFIG, ...cfg };
  } catch {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  // Persist only the canonical `companion` field — drop the legacy `pet`
  // alias so configs self-normalize over time.
  const { pet, ...canonical } = cfg;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(canonical, null, 2));
}

function daemonRunning() {
  try {
    const pid = parseInt(fs.readFileSync(PID_PATH, 'utf8').trim(), 10);
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    try { fs.unlinkSync(PID_PATH); } catch {}
    return false;
  }
}

function sendCommand(cmd, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.createConnection(IPC_PATH);
    let done = false;
    const finish = (ok) => { if (done) return; done = true; sock.destroy(); resolve(ok); };
    sock.on('connect', () => { sock.write(cmd); sock.end(); finish(true); });
    sock.on('error', () => finish(false));
    setTimeout(() => finish(false), timeoutMs);
  });
}

function resolveElectronBinary() {
  // The `electron` npm module, when required from plain Node, exports the
  // absolute path to the platform-appropriate Electron binary.
  const search = [
    path.join(PLUGIN_ROOT, 'node_modules', 'electron'),
  ];
  for (const p of search) {
    try {
      const bin = require(p);
      if (typeof bin === 'string' && fs.existsSync(bin)) return bin;
    } catch {}
  }
  return null;
}

// Rotate the daemon log to a single `.old` backup if it has grown past the
// cap. Called right before we (re)open the log for a fresh spawn. Best-effort:
// any fs error is swallowed since logging must never block starting the
// companion.
function rotateLogIfLarge() {
  try {
    if (fs.statSync(LOG_PATH).size > LOG_MAX_BYTES) {
      fs.renameSync(LOG_PATH, `${LOG_PATH}.old`); // clobbers any prior .old
    }
  } catch {
    // file doesn't exist yet, or rename failed — nothing to rotate.
  }
}

// One-time bootstrap: if electron isn't in node_modules yet, kick off
// `npm install` in the background. The current hook event won't render —
// we leave a sentinel file so we don't spawn a second install in parallel.
function bootstrapInstall() {
  const sentinel = path.join(PLUGIN_ROOT, '.install-in-progress');
  if (fs.existsSync(sentinel)) {
    // a previous hook already started an install; just bail.
    return;
  }
  try { fs.writeFileSync(sentinel, String(Date.now())); } catch {}
  rotateLogIfLarge();
  const logFd = fs.openSync(LOG_PATH, 'a');
  fs.writeSync(logFd,
    `[${new Date().toISOString()}] electron not found, running 'npm install' in background...\n`);
  // On Windows `npm` is `npm.cmd`; only the shell can resolve it. `shell:true`
  // is harmless on macOS/Linux. `windowsHide` suppresses the flash-of-cmd
  // window when detached on Windows.
  const child = spawn('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: PLUGIN_ROOT,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: process.env,
    shell: true,
    windowsHide: true,
  });
  child.unref();
  child.on('exit', () => {
    try { fs.unlinkSync(sentinel); } catch {}
  });
}

async function spawnDaemon() {
  const electron = resolveElectronBinary();
  if (!electron) {
    bootstrapInstall();
    process.stderr.write(
      `[companion] electron not installed yet — running 'npm install' in the\n` +
      `            background. The companion will appear on the next hook event.\n` +
      `            Progress: ${LOG_PATH}\n`
    );
    return false;
  }
  // Clean stale socket so the new daemon can bind.
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(IPC_PATH); } catch {}
  }
  rotateLogIfLarge();
  const logFd = fs.openSync(LOG_PATH, 'a');
  spawn(electron, [MAIN_JS], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    cwd: PLUGIN_ROOT,
    windowsHide: true,
  }).unref();

  // Wait until the daemon writes its pid and opens the socket.
  for (let i = 0; i < 80; i++) {
    if (daemonRunning() && await sendCommand('ping')) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

async function ensureDaemon() {
  if (daemonRunning() && await sendCommand('ping')) return true;
  return spawnDaemon();
}

async function cmdShow(mode) {
  const cfg = loadConfig();
  if (!cfg.enabled) return 0;
  if (!await ensureDaemon()) {
    process.stderr.write('[companion] failed to start daemon\n');
    return 1;
  }
  await sendCommand(`show ${mode}`);
  return 0;
}

async function cmdHide() {
  if (daemonRunning()) await sendCommand('hide');
  return 0;
}

function cmdOn() {
  const cfg = loadConfig(); cfg.enabled = true; saveConfig(cfg);
  console.log('[companion] enabled');
  return 0;
}

async function cmdOff() {
  const cfg = loadConfig(); cfg.enabled = false; saveConfig(cfg);
  if (daemonRunning()) await sendCommand('hide');
  console.log('[companion] disabled (silenced until `companion on`)');
  return 0;
}

async function cmdKill() {
  if (daemonRunning()) {
    await sendCommand('quit');
    await new Promise(r => setTimeout(r, 300));
  }
  try {
    const pid = parseInt(fs.readFileSync(PID_PATH, 'utf8').trim(), 10);
    if (pid) process.kill(pid, 'SIGTERM');
  } catch {}
  try { fs.unlinkSync(PID_PATH); } catch {}
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(IPC_PATH); } catch {}
  }
  return 0;
}

function cmdStatus() {
  const cfg = loadConfig();
  console.log(JSON.stringify({
    enabled: cfg.enabled,
    companion: cfg.companion,
    running: daemonRunning(),
    ipc_path: IPC_PATH,
    config_path: CONFIG_PATH,
    plugin_root: PLUGIN_ROOT,
  }, null, 2));
  return 0;
}

function cmdList() {
  const companions = listCompanions();
  const current = loadConfig().companion;
  if (!companions.length) {
    console.log(`no companions found in ${RESOURCES_DIR}`);
    return 0;
  }
  for (const c of companions) {
    const counts = companionAssetCount(c);
    const have = ['working', 'idle', 'sleep', 'stop']
      .map(m => counts[m] ? `${m}.${counts[m]}` : `${m}.MISSING`)
      .join(', ');
    const marker = c === current ? ' *' : '  ';
    console.log(`${marker} ${c.padEnd(12)}  ${have}`);
  }
  console.log(`\n* = current. Switch with: node cli/companion.js use <name>`);
  return 0;
}

async function cmdUse(name) {
  if (!name) {
    process.stderr.write('usage: companion use <name>\n');
    return 2;
  }
  const companions = listCompanions();
  if (!companions.includes(name)) {
    process.stderr.write(
      `[companion] unknown companion "${name}". available: ${companions.join(', ') || '(none)'}\n` +
      `            drop assets into ${path.join(RESOURCES_DIR, name)}/ first.\n`
    );
    return 1;
  }
  const counts = companionAssetCount(name);
  const missing = ['working', 'idle', 'sleep', 'stop'].filter(m => !counts[m]);
  if (missing.length === 4) {
    process.stderr.write(
      `[companion] "${name}" has no assets yet. Drop {working,idle,sleep,stop}.{webp|gif|...} ` +
      `into ${path.join(RESOURCES_DIR, name)}/\n`
    );
    return 1;
  }
  const cfg = loadConfig();
  cfg.companion = name;
  saveConfig(cfg);
  console.log(`[companion] switched to ${name}`);
  if (missing.length) {
    console.log(`            (note: missing modes: ${missing.join(', ')})`);
  }
  if (daemonRunning()) await sendCommand('refresh');
  return 0;
}

async function main(argv) {
  const op = argv[0] || 'status';
  switch (op) {
    case 'show':   return cmdShow(argv[1] || 'idle');
    case 'hide':   return cmdHide();
    case 'on':     return cmdOn();
    case 'off':    return cmdOff();
    case 'kill':   return cmdKill();
    case 'status': return cmdStatus();
    case 'list':   return cmdList();
    case 'use':    return cmdUse(argv[1]);
    default:
      process.stderr.write(`unknown command: ${op}\n`);
      return 2;
  }
}

main(process.argv.slice(2)).then(code => process.exit(code || 0));
