#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function loadProfileEnvironment() {
  if (process.platform !== 'darwin') return;

  const profilePath = join(homedir(), '.profile');
  if (!existsSync(profilePath)) return;

  let output;
  try {
    output = execFileSync(
      '/bin/bash',
      [
        '--noprofile',
        '--norc',
        '-c',
        'source "$1" >/dev/null 2>&1 || exit $?; printf "__BRIDGE_PROFILE_ENV__\\0"; /usr/bin/env -0',
        'bridge-profile-env',
        profilePath,
      ],
      { env: process.env, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
    );
  } catch (err) {
    const status = typeof err?.status === 'number' ? ` (exit ${err.status})` : '';
    console.error(`Failed to load ~/.profile${status}; bridge startup aborted.`);
    process.exit(1);
  }

  const marker = Buffer.from('__BRIDGE_PROFILE_ENV__\0');
  if (!output.subarray(0, marker.length).equals(marker)) {
    console.error('Failed to load ~/.profile; bridge startup aborted.');
    process.exit(1);
  }

  const loaded = new Map();
  for (const entry of output.subarray(marker.length).toString('utf8').split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    loaded.set(entry.slice(0, separator), entry.slice(separator + 1));
  }

  for (const key of Object.keys(process.env)) {
    if (!loaded.has(key)) delete process.env[key];
  }
  for (const [key, value] of loaded) process.env[key] = value;
}

loadProfileEnvironment();
await import('../dist/cli.js');
