#!/usr/bin/env node
// UserPromptSubmit -> `working` state. Fire-and-forget: spawns the companion
// CLI detached so the hook returns immediately.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const CLI = path.join(PLUGIN_ROOT, 'cli', 'companion.js');

let _buf = '';
process.stdin.on('data', c => { _buf += c; });
process.stdin.on('end', () => trigger());
setTimeout(trigger, 50);

let _fired = false;
function trigger() {
  if (_fired) return;
  _fired = true;
  if (!fs.existsSync(CLI)) process.exit(0);
  const child = spawn(process.execPath, [CLI, 'show', 'working'], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    windowsHide: true,
  });
  child.unref();
  process.exit(0);
}
