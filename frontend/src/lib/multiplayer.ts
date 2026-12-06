// Multiplayer glue (basra pattern, adapted for a real-time chase).
//
// Two humans share one maze: one is the prisoner, one the monster. The
// backend room is a rendezvous + mailbox, not a referee — each client
// simulates its OWN entity locally (instant input response), posts its
// side of the game through the room with overwrite semantics, and polls
// the other side's channel. The remote entity is dead-reckoned between
// posts, so chain latency reads as a monster that keeps stalking rather
// than one that teleports.
//
// Authority is split by role, not by host/guest: the PRISONER's client
// is the referee for everything that ends or advances a round (gem
// pickups, being caught, descending) — you are caught when the monster
// touches you on YOUR screen, which is never unfair to the victim.
// Multiplayer runs are honor games: nothing touches the tally or the
// scoreboard.

import { call, callFireAndForget, encodeEmpty, encodeTexts, query, getSender } from '../thebes';

// ─── Types ───────────────────────────────────────────────────────────

export type Role = 'monster' | 'prisoner';
export type RolePick = Role | 'random';

/// One side's channel through the room. Short keys — this travels on
/// every post.
export interface NetState {
  x: number; // own entity position, px (rounded)
  y: number;
  d: number; // facing: 0=down 1=left 2=right 3=up
  m: boolean; // currently moving
  tx: number | null; // current target block center, px (dead reckoning)
  ty: number | null;
  lvl: number; // depth currently being played
  st: 'intro' | 'play' | 'caught' | 'desc'; // round status from this side
  gm: number; // collected-gems bitmask this level (prisoner-authoritative)
  ev: number; // event counter — bumps whenever st / lvl / gm change
  t: number; // sender-side post counter — receivers drop out-of-order posts
}

export interface RoomStatus {
  phase: 'lobby' | 'playing' | 'dead' | 'gone';
  roomId?: string;
  hostName?: string;
  hostReady?: boolean;
  isPublic?: boolean;
  guestName?: string | null;
  guestReady?: boolean;
  youAre?: 'host' | 'guest' | 'spectator';
  hostPick?: RolePick;
  guestPick?: RolePick;
  hostRole?: Role | '';
  mazeSeed?: number;
  hostSeq?: number;
  guestSeq?: number;
  /** Presence: each side's last heartbeat timestamp (consensus ms). */
  hostSeenMs?: number;
  guestSeenMs?: number | null;
  hostState?: NetState | null;
  guestState?: NetState | null;
  /** WebRTC signaling blobs (JSON text: {type,sdp}); you only ever see
   *  the OTHER side's. Fallback carrier when the RT lane is absent. */
  hostSig?: string | null;
  guestSig?: string | null;
}

/// Everything the game screen needs to run a multiplayer round.
export interface MpSession {
  roomId: string;
  role: Role;
  isHost: boolean;
  seed: number;
  myName: string;
  oppName: string;
}

export interface PublicRoom {
  roomId: string;
  hostName: string;
}

// ─── Presence ────────────────────────────────────────────────────────

/// A player looks "gone" after this much heartbeat silence (pings run
/// every PING_MS; this allows a couple of misses plus receipt latency).
export const PRESENCE_STALE_MS = 25_000;
export const PING_MS = 10_000;

/// Presence detector for the other player. Validator clocks differ, so
/// never compare their timestamps to ours — instead watch whether the
/// opponent's consensus-written heartbeat stamp keeps ADVANCING, timed
/// against our own wall clock.
export function createPresenceTracker(watch: 'host' | 'guest'): (s: RoomStatus) => boolean {
  let lastStamp: number | null = null;
  let lastAdvance = Date.now();
  return (s: RoomStatus): boolean => {
    if (s.phase === 'dead' || s.phase === 'gone') return true;
    const stamp = watch === 'guest' ? s.guestSeenMs : s.hostSeenMs;
    if (typeof stamp !== 'number') {
      // No opponent seated yet — nothing to be stale.
      lastAdvance = Date.now();
      return false;
    }
    if (stamp !== lastStamp) {
      lastStamp = stamp;
      lastAdvance = Date.now();
    }
    return Date.now() - lastAdvance > PRESENCE_STALE_MS;
  };
}

// ─── Room API (thin wrappers over the canister) ──────────────────────

// Update calls share one per-browser nonce sequence — run them one at
// a time so a heartbeat can never race a state post. (The single-player
// stats chain is idle during multiplayer, so the two chains never hold
// in-flight nonces at the same time.)
let updateChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = updateChain.then(fn, fn);
  updateChain = next.catch(() => {});
  return next;
}

export async function createRoom(playerName: string, isPublic: boolean): Promise<string> {
  return String(
    await serialized(() =>
      call('create_room', encodeTexts(getSender(), playerName, isPublic ? 'public' : 'private'))
    )
  );
}

export async function listPublicRooms(): Promise<PublicRoom[]> {
  const raw = String(await query('list_public_rooms', encodeEmpty()));
  return JSON.parse(raw) as PublicRoom[];
}

export async function joinRoom(roomId: string, playerName: string): Promise<void> {
  await serialized(() => call('join_room', encodeTexts(roomId, getSender(), playerName)));
}

export async function pingRoom(roomId: string): Promise<void> {
  // Fire-and-forget: a heartbeat needs no reply and must never queue
  // behind (or block) anything else.
  await callFireAndForget('ping', encodeTexts(roomId, getSender()));
}

export async function setRole(roomId: string, pick: RolePick): Promise<void> {
  await serialized(() => call('set_role', encodeTexts(roomId, getSender(), pick)));
}

export async function setReady(roomId: string, ready: boolean): Promise<void> {
  await serialized(() => call('set_ready', encodeTexts(roomId, getSender(), ready ? '1' : '0')));
}

export async function startMatch(roomId: string): Promise<void> {
  await serialized(() => call('start_game', encodeTexts(roomId, getSender())));
}

export async function backToLobby(roomId: string): Promise<void> {
  await serialized(() => call('back_to_lobby', encodeTexts(roomId, getSender())));
}

export async function leaveRoom(roomId: string): Promise<void> {
  await serialized(() => call('leave_room', encodeTexts(roomId, getSender())));
}

/// Post my WebRTC SDP blob through the chain (signaling fallback for
/// gateways without the RT lane). Fire-and-forget: the caller re-ships
/// periodically until the DataChannel opens, and the room field has
/// overwrite semantics, so a lost submit costs one retry interval.
export async function postSignal(roomId: string, sigJson: string): Promise<void> {
  await callFireAndForget('post_signal', encodeTexts(roomId, getSender(), sigJson));
}

export async function roomStatus(roomId: string): Promise<RoomStatus> {
  const raw = String(await query('room_status', encodeTexts(roomId, getSender())));
  const s = JSON.parse(raw) as RoomStatus & { hostState?: unknown; guestState?: unknown };
  // Net states travel double-encoded (escaped strings) so a player's
  // payload can never inject keys into the status object. Parse each
  // defensively — a malformed post from the other side is ignored, not
  // fatal.
  for (const key of ['hostState', 'guestState'] as const) {
    const v = s[key];
    if (typeof v === 'string') {
      try {
        s[key] = JSON.parse(v) as NetState;
      } catch {
        s[key] = null;
      }
    } else {
      s[key] = null;
    }
  }
  return s as RoomStatus;
}

// ─── Net posting (fire-and-forget) ───────────────────────────────────
//
// Position posts never wait for finalization: the submit itself is
// ~15ms, finalization happens in the background (~0.5-1s), and the next
// post supersedes this one anyway — a lost message is repaired by the
// one after it. Chain execution COULD reorder two in-flight posts, so
// every post carries a sender-side counter `t` and receivers drop
// anything older than what they've already applied.

let postBusy = false;

export function postNet(roomId: string, state: NetState): void {
  // One in flight at a time: on a slow link the 700ms ticks would stack
  // otherwise. A skipped tick loses nothing — the next one carries
  // fresher data, and event fields (st/gm/lvl) persist until delivered.
  if (postBusy) return;
  postBusy = true;
  void callFireAndForget(
    'post_net',
    encodeTexts(roomId, getSender(), JSON.stringify(state))
  )
    .catch(() => {})
    .finally(() => {
      postBusy = false;
    });
}

// ─── Active-room bookkeeping ─────────────────────────────────────────
//
// Navigation that bypasses a component's own leave button still needs
// to tell the room goodbye, so the other player finds out instead of
// waiting on a ghost. Components register the room they occupy.

let activeRoom: string | null = null;

export function setActiveRoom(roomId: string | null): void {
  activeRoom = roomId;
}

export function leaveActiveRoom(): void {
  if (!activeRoom) return;
  const id = activeRoom;
  activeRoom = null;
  void leaveRoom(id).catch(() => {});
}

// ─── Seeded RNG (shared maze generation) ─────────────────────────────

/// mulberry32 — tiny deterministic PRNG. Both clients build each level
/// from the same room seed, so the mazes are identical without ever
/// shipping a layout over the wire.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/// Per-depth seed: mix the room seed with the level number so every
/// depth is a fresh maze but both clients agree on all of them.
export function levelSeed(baseSeed: number, level: number): number {
  return (baseSeed ^ Math.imul(level, 0x9e3779b9)) >>> 0;
}
