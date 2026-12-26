import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAppServerBackend } from '../src/agent/codex-appserver/backend';
import { shutdownResidentClients } from '../src/agent/codex-appserver/client-pool';
import { writeNodeExecutable } from './helpers/node-executable';

const FAKE_SERVER = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
let buf = '';
let turnSeq = 0;
let compactSeq = 0;
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const turnEvent = (method, turnId, status = 'completed', extra = {}) =>
  send({
    method,
    params: {
      threadId: 'host',
      turn: { id: turnId, status, items: [], itemsView: 'full', error: null, startedAt: null, completedAt: null, durationMs: null, ...extra },
    },
  });
const mode = () => {
  try { return fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim(); }
  catch { return 'ok'; }
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (typeof msg.id !== 'number') return;
  if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'host' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const text = msg.params?.input?.[0]?.text ?? '';
    const id = 'turn-' + (++turnSeq);
    send({ id: msg.id, result: { turn: { id } } });
    turnEvent('turn/started', id, 'inProgress');
    if (text === 'fail') {
      send({
        method: 'error',
        params: { threadId: 'host', turnId: id, willRetry: false, error: { message: 'contextWindowExceeded' } },
      });
      setTimeout(() => turnEvent('turn/completed', id, 'failed'), 10);
      return;
    }
    send({ method: 'item/agentMessage/delta', params: { threadId: 'host', turnId: id, itemId: 'm-' + id, delta: 'ok' } });
    turnEvent('turn/completed', id, 'completed');
    return;
  }
  if (msg.method === 'thread/compact/start') {
    const m = mode();
    if (m === 'reject') {
      send({ id: msg.id, error: { code: -32000, message: 'compact rejected' } });
      return;
    }
    // Simulate a late stale terminal arriving after the compact request.
    if (m === 'stale' || m === 'ok') {
      turnEvent('turn/completed', 'stale-before-compact', 'completed');
    }
    send({ id: msg.id, result: {} });
    const id = 'compact-' + (++compactSeq);
    setTimeout(() => {
      turnEvent('turn/started', id, 'inProgress');
      setTimeout(() => {
        if (m === 'failed') {
          turnEvent('turn/completed', id, 'failed', { error: { message: 'compact boom' } });
          return;
        }
        if (m !== 'noop') {
          send({ method: 'thread/compacted', params: { threadId: 'host', turnId: id } });
        }
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'host',
            turnId: id,
            tokenUsage: { last: { totalTokens: 1234 }, modelContextWindow: 950000 },
          },
        });
        turnEvent('turn/completed', id, 'completed');
      }, 60);
    }, 70);
    return;
  }
  send({ id: msg.id, result: {} });
});
setInterval(() => {}, 1 << 30);
`;

const dir = mkdtempSync(join(tmpdir(), 'codex-compact-'));
const { bin } = writeNodeExecutable(dir, 'codex', FAKE_SERVER);
const modeFile = join(dir, 'mode.txt');
const previousBin = process.env.CODEX_BIN;
process.env.CODEX_BIN = bin;

beforeEach(() => {
  writeFileSync(modeFile, 'ok');
});

afterEach(async () => {
  await shutdownResidentClients();
});

afterAll(() => {
  if (previousBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = previousBin;
  rmSync(dir, { recursive: true, force: true });
});

describe('Codex manual compaction', () => {
  it('ignores stale terminal events and waits for the real compact turn', async () => {
    writeFileSync(modeFile, 'stale');
    const thread = await new CodexAppServerBackend().startThread({ cwd: dir });
    try {
      const failed: string[] = [];
      for await (const ev of thread.runStreamed({ text: 'fail' }).events) failed.push(ev.type);
      expect(failed).toContain('error');

      const started = Date.now();
      const result = await thread.compact();
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      expect(result).toEqual({ compacted: true, usage: { usedTokens: 1234, contextWindow: 950000 } });

      const next: string[] = [];
      for await (const ev of thread.runStreamed({ text: 'after' }).events) next.push(ev.type);
      expect(next).toEqual(['turn_started', 'text_delta', 'done']);
    } finally {
      await thread.close();
    }
  });

  it('reports a failed compact turn as an error instead of success', async () => {
    writeFileSync(modeFile, 'failed');
    const thread = await new CodexAppServerBackend().startThread({ cwd: dir });
    try {
      await expect(thread.compact()).rejects.toThrow('compact boom');
    } finally {
      await thread.close();
    }
  });

  it('reports compacted=false when the turn finishes without thread/compacted', async () => {
    writeFileSync(modeFile, 'noop');
    const thread = await new CodexAppServerBackend().startThread({ cwd: dir });
    try {
      await expect(thread.compact()).resolves.toMatchObject({ compacted: false });
    } finally {
      await thread.close();
    }
  });

  it('surfaces an immediate thread/compact/start rejection', async () => {
    writeFileSync(modeFile, 'reject');
    const thread = await new CodexAppServerBackend().startThread({ cwd: dir });
    try {
      await expect(thread.compact()).rejects.toThrow('compact rejected');
    } finally {
      await thread.close();
    }
  });
});
