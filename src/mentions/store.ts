import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ManagedCardSendResult } from '../card/managed';
import type { Draft } from './card';

export interface SavedCard extends Draft, ManagedCardSendResult {
  refresh?: boolean;
}

interface State {
  owner: string;
  since: number;
  cursor: number;
  repliesCursor: number;
  cards: Record<string, SavedCard>;
  answered: Record<string, number>;
}

/** No raw conversation history. Keep the last seven days of DM drafts, including
 * their delivery and click state, under the individual bot's private directory. */
export class MentionStore {
  private writes: Promise<void> = Promise.resolve();

  private constructor(private readonly file: string, readonly state: State) {}

  static async open(file: string, owner: string, now: number): Promise<MentionStore> {
    let state: State;
    try {
      state = JSON.parse(await readFile(file, 'utf8')) as State;
      if (state.owner !== owner || !state.cards || !state.answered
        || ![state.cursor, state.since, state.repliesCursor].every(Number.isFinite)) {
        throw new Error('invalid mention state');
      }
      for (const item of Object.values(state.cards)) {
        // A crash during a send may have happened after the API accepted it.
        if (item.mode === 'sending') {
          item.mode = 'uncertain';
          item.refresh = true;
          item.revision++;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      state = { owner, since: now, cursor: now, repliesCursor: now, cards: {}, answered: {} };
    }
    const store = new MentionStore(file, state);
    await store.save();
    return store;
  }

  save(): Promise<void> {
    // A small preview of an owner's manual reply may be shown on the live DM,
    // but we don't keep a second local copy of the owner's original text.
    const snapshot = JSON.stringify(this.state, (key, value) => key === 'manualText' ? undefined : value);
    const write = this.writes.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, snapshot, { mode: 0o600, flag: 'wx' });
        await rename(tmp, this.file);
      } finally {
        await rm(tmp, { force: true });
      }
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
