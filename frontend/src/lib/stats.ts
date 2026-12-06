// On-chain game client: tally, usernames, scoreboard, and the run
// protocol. A thin wrapper over the thebes.ts wire client.
//
// The run protocol is the anti-tamper core. The client NEVER sends a
// score: it opens a run (start), reports gems one at a time as they
// are collected, and the backend keeps the count behind plausibility
// floors. Dying finalizes at the server's number. Nothing here holds a
// total worth editing from the console.
//
// Gameplay updates are best-effort: play must never stall because a
// consensus round is slow, so failures are swallowed. All updates are
// serialized through one promise chain, both to keep the sender nonce
// sequence orderly and so record_gem always runs after the start_run
// that produced its run id.

import { call, query, encodeEmpty, encodeText, encodeTexts } from '../thebes';

export interface GameStats {
  runs: number;
  escapes: number;
  captures: number;
}

export interface ScoreEntry {
  name: string;
  score: number;
}

export interface RunResult {
  score: number;
  best: number;
}

let updateChain: Promise<unknown> = Promise.resolve();
let runId: string | null = null;

function enqueue(label: string, fn: () => Promise<unknown>): void {
  updateChain = updateChain.then(fn).catch((e) => console.warn(`stats: ${label} failed:`, e));
}

// ─── Runs ────────────────────────────────────────────────────────────

/** Open a run for a signed-in player. Call sites gate on auth. */
export function startRun(memphisName: string): void {
  enqueue('start_run', async () => {
    runId = String(await call('start_run', encodeText(memphisName)));
  });
}

/** Report one collected gem. The server keeps the count. */
export function reportGem(): void {
  enqueue('record_gem', async () => {
    if (runId) await call('record_gem', encodeText(runId));
  });
}

/** All five gems taken; the run continues into the next maze. */
export function completeLevel(): void {
  enqueue('complete_level', async () => {
    if (runId) await call('complete_level', encodeText(runId));
  });
}

/**
 * The monster won. Resolves to the server-recorded result, or null
 * when there is no run (anonymous play) or the call fails.
 */
export function endRunDied(): Promise<RunResult | null> {
  const p = updateChain
    .then(async () => {
      if (!runId) return null;
      const id = runId;
      runId = null;
      const raw = JSON.parse(String(await call('die_run', encodeText(id))));
      return { score: Number(raw.score), best: Number(raw.best) } as RunResult;
    })
    .catch((e) => {
      console.warn('stats: die_run failed:', e);
      return null;
    });
  updateChain = p;
  return p;
}

/** The player quit (Home / pause). Nothing is recorded. */
export function abandonRun(): void {
  enqueue('abandon_run', async () => {
    if (runId) {
      const id = runId;
      runId = null;
      await call('abandon_run', encodeText(id));
    }
  });
}

// ─── Tally, usernames, scoreboard ────────────────────────────────────

export async function fetchStats(): Promise<GameStats> {
  const raw = await query('get_stats', encodeEmpty());
  const j = JSON.parse(String(raw));
  return { runs: Number(j.runs), escapes: Number(j.escapes), captures: Number(j.captures) };
}

export async function fetchHighScores(): Promise<ScoreEntry[]> {
  const raw = await query('get_high_scores', encodeEmpty());
  const j = JSON.parse(String(raw)) as { name: string; score: number }[];
  return j.map((e) => ({ name: String(e.name), score: Number(e.score) }));
}

export async function fetchUsername(memphisName: string): Promise<string> {
  return String(await query('get_username', encodeText(memphisName)));
}

/** Claims a username; throws with the backend's reason (e.g. taken). */
export async function saveUsername(memphisName: string, username: string): Promise<string> {
  return String(await call('set_username', encodeTexts(memphisName, username)));
}
