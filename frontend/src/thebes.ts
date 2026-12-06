// thebes.ts — minimal browser client for a Thebes backend canister.
//
// Talks the node HTTP surface the way the substrate's own dapps do
// (sample-dapp / memphis-client pattern):
//
//   query:  POST /api/query    { canister_id, method, arg, sender: "" }
//   update: GET  /api/next_nonce?sender=…
//           POST /api/call     { canister_id, method, arg, sender, nonce, signature }
//           GET  /api/receipt?hash=…   (poll until the chain finalizes)
//
// `arg` and `reply` are hex-encoded Candid bytes. This file hand-rolls
// exactly the Candid subset the starter backend uses — text, nat,
// nat64 — so the template has zero runtime dependencies. Grow it as
// your interface grows, or swap in a full Candid library later.

export const BACKEND_CANISTER_ID = 112723102560103;

// Same-origin when served from the chain via the boundary
// (/_/raw/<cid>/…). The Vite dev server proxies /api there too, so
// `npm run dev` works against the live network out of the box.
const BASE = "";

// ─── hex ─────────────────────────────────────────────────────────────

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 ? "0" + hex : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ─── LEB128 (unsigned + signed) ──────────────────────────────────────

function uleb(n: bigint): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n === 0n) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

function ulebDecode(buf: Uint8Array, off: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buf[off++];
    if (byte === undefined) throw new Error("candid: truncated uleb128");
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, off];
    shift += 7n;
  }
}

function slebDecode(buf: Uint8Array, off: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buf[off++];
    if (byte === undefined) throw new Error("candid: truncated sleb128");
    result |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if ((byte & 0x80) === 0) {
      if (byte & 0x40) result -= 1n << shift; // sign-extend
      return [result, off];
    }
  }
}

// ─── Candid encode (the subset the starter needs) ────────────────────

const MAGIC = [0x44, 0x49, 0x44, 0x4c]; // "DIDL"
const TYPE_TEXT_SLEB = 0x71; // sleb128(-15), the `text` type code

/// Encode zero arguments: `()`.
export function encodeEmpty(): string {
  return bytesToHex(new Uint8Array([...MAGIC, 0, 0]));
}

/// Encode a single `(text)` argument.
export function encodeText(s: string): string {
  const utf8 = new TextEncoder().encode(s);
  return bytesToHex(
    new Uint8Array([
      ...MAGIC,
      0, // empty type table (primitives don't need entries)
      1, // one argument
      TYPE_TEXT_SLEB,
      ...uleb(BigInt(utf8.length)),
      ...utf8,
    ])
  );
}

/// Encode N `text` arguments: `(text, text, ...)`.
export function encodeTexts(...ss: string[]): string {
  const bytes: number[] = [...MAGIC, 0, ss.length];
  for (let i = 0; i < ss.length; i++) bytes.push(TYPE_TEXT_SLEB);
  for (const s of ss) {
    const utf8 = new TextEncoder().encode(s);
    bytes.push(...uleb(BigInt(utf8.length)), ...utf8);
  }
  return bytesToHex(new Uint8Array(bytes));
}

// ─── Candid decode (text | nat | nat64) ──────────────────────────────

/// Decode a single-value Candid reply. Supports the primitive returns
/// the starter backend produces: text (0x71), nat (0x7d), nat64 (0x78).
export function decodeReply(hex: string): string | bigint {
  const buf = hexToBytes(hex);
  if (buf.length < 6 || buf[0] !== 0x44 || buf[1] !== 0x49 || buf[2] !== 0x44 || buf[3] !== 0x4c) {
    throw new Error("candid: bad magic in reply");
  }
  let off = 4;
  let tableCount: bigint;
  [tableCount, off] = ulebDecode(buf, off);
  if (tableCount !== 0n) {
    throw new Error(
      "candid: reply uses compound types; this starter client decodes primitives only — extend thebes.ts"
    );
  }
  let argCount: bigint;
  [argCount, off] = ulebDecode(buf, off);
  if (argCount === 0n) return "";
  let ty: bigint;
  [ty, off] = slebDecode(buf, off);
  switch (ty) {
    case -15n: {
      // text
      let len: bigint;
      [len, off] = ulebDecode(buf, off);
      return new TextDecoder().decode(buf.slice(off, off + Number(len)));
    }
    case -3n: {
      // nat
      const [v] = ulebDecode(buf, off);
      return v;
    }
    case -8n: {
      // nat64, 8 bytes little-endian
      let v = 0n;
      for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(buf[off + i]);
      return v;
    }
    default:
      throw new Error(`candid: unsupported reply type ${ty}; extend thebes.ts`);
  }
}

// ─── sender identity: a per-browser Ed25519 key ──────────────────────
//
// Updates need a sender + nonce. Since V150 (INV-SENDER-AUTH) the substrate
// refuses an unsigned update that names a sender (UNSIGNED_NAMED_SENDER): a
// named sender must be a 32-byte Ed25519 public key and the message must
// carry that key's signature. The key only owns this browser's NONCE SLOT —
// the backend never reads msg_caller; who-you-are travels in the args. So a
// key kept in localStorage is enough.
//
// Scoped per backend cid. localStorage is per-ORIGIN, and every app on the
// gateway shares one origin, so an unscoped key hands the SAME sender to
// every project — their nonce sequences then interleave and one app's
// submit gets rejected as a replay of another's.

export interface Signer {
  /** hex of the 32-byte Ed25519 public key — the message's `sender` */
  sender: string;
  pub: Uint8Array;
  key: CryptoKey;
}

const SIGNER_KEY = `thebes-sender-key:${BACKEND_CANISTER_ID}`;

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function signerFromJwk(jwk: JsonWebKey): Promise<Signer> {
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x || !jwk.d) {
    throw new Error("not an Ed25519 private key");
  }
  const pub = b64urlToBytes(jwk.x);
  if (pub.length !== 32) throw new Error("Ed25519 public key must be 32 bytes");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
  return { sender: bytesToHex(pub), pub, key };
}

async function loadOrCreateSigner(): Promise<Signer> {
  try {
    const saved = localStorage.getItem(SIGNER_KEY);
    if (saved) return await signerFromJwk(JSON.parse(saved));
  } catch {
    // Storage blocked, or a corrupt entry — mint a fresh key below. A new key
    // is a new sender with a fresh nonce slot, so nothing is lost.
  }
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  try {
    localStorage.setItem(SIGNER_KEY, JSON.stringify(jwk));
  } catch {
    // Private mode etc. — the key still works for this page load.
  }
  return signerFromJwk(jwk);
}

let signerPromise: Promise<Signer> | null = null;
function signer(): Promise<Signer> {
  if (!signerPromise) {
    signerPromise = loadOrCreateSigner().catch((e) => {
      signerPromise = null; // let the next call retry
      throw new Error(`this browser can't create a signing key (Ed25519): ${e}`);
    });
  }
  return signerPromise;
}

/** The exact bytes the substrate verifies for a Call (egypt-state
    `IngressMessage::signing_payload`): domain, variant 0x02, u64 canister id,
    u32-length-prefixed method / arg / sender, u64 nonce — all big-endian. */
export function callSigningPayload(
  canisterId: number,
  method: string,
  arg: Uint8Array,
  sender: Uint8Array,
  nonce: number
): Uint8Array {
  const domain = new TextEncoder().encode("egypt-l1-ingress-v1");
  const m = new TextEncoder().encode(method);
  const out = new Uint8Array(domain.length + 1 + 8 + 4 + m.length + 4 + arg.length + 4 + sender.length + 8);
  const dv = new DataView(out.buffer);
  let o = 0;
  out.set(domain, o);
  o += domain.length;
  out[o++] = 0x02;
  dv.setBigUint64(o, BigInt(canisterId));
  o += 8;
  for (const part of [m, arg, sender]) {
    dv.setUint32(o, part.length);
    o += 4;
    out.set(part, o);
    o += part.length;
  }
  dv.setBigUint64(o, BigInt(nonce));
  return out;
}

async function signCall(s: Signer, method: string, argHex: string, nonce: number): Promise<string> {
  const payload = callSigningPayload(BACKEND_CANISTER_ID, method, hexToBytes(argHex), s.pub, nonce);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, s.key, payload);
  return bytesToHex(new Uint8Array(sig));
}

// ─── seat identity ───────────────────────────────────────────────────

/// This browser's stable player id. Exported because multiplayer rooms key
/// membership on it (who is host, who is guest) — passed to the backend as an
/// ARGUMENT. It used to double as the transport sender; since V150 that must
/// be an Ed25519 key (see `signer`), so the two are separate now. The stored
/// value is unchanged, so seats survive.
export function getSender(): string {
  return seatId();
}

function seatId(): string {
  // Scoped per backend cid. localStorage is per-ORIGIN, and every app on
  // the gateway shares one origin, so an unscoped key hands the SAME
  // sender to every project — their nonce sequences then interleave and
  // one app's submit gets rejected as a replay of another's.
  const KEY = `thebes-demo-sender:${BACKEND_CANISTER_ID}`;
  let s = localStorage.getItem(KEY);
  if (!s) {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    s = bytesToHex(b);
    localStorage.setItem(KEY, s);
  }
  return s;
}

// ─── transient-tolerant fetch ─────────────────────────────────────────
//
// The boundary fans out to a validator set; when one validator is
// briefly unreachable the gateway answers 502 with
// "validator unreachable". That is transient — the next attempt routes
// elsewhere. Retry a few times with backoff so a healthy cluster never
// surfaces a scary error to the user. Only idempotent reads and the
// pre-submit steps use this; the submitted update itself is never
// retried (that could double-execute), its receipt is polled instead.

const RETRIES = 3;

function isTransient(status: number, body: string): boolean {
  return (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /validator unreachable|no healthy validator|unhealthy/i.test(body)
  );
}

async function fetchWithRetry(url: string, init?: RequestInit): Promise<any> {
  let lastErr = "";
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
    try {
      const r = await fetch(url, init);
      const text = await r.text();
      if (!r.ok && isTransient(r.status, text)) {
        lastErr = `HTTP ${r.status}: ${text.slice(0, 200)}`;
        continue;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`malformed reply: ${text.slice(0, 200)}`);
      }
    } catch (e) {
      // Network-level failure (DNS, connection reset) — also transient.
      lastErr = String(e);
    }
  }
  throw new Error(`the network is briefly unreachable — please try again (${lastErr})`);
}

// ─── nonce management ────────────────────────────────────────────────
//
// The gateway's next_nonce reflects FINALIZED messages only, so fetching
// it before every call races our own in-flight updates: the same nonce
// gets handed out twice, the substrate rejects the replay at EXECUTION
// time (the submit still queues!), and the message is silently lost —
// measured on the local net. Instead keep a local monotonic counter,
// initialized from next_nonce once. The substrate only requires
// nonce > last-seen and allows gaps (also measured), so in-flight
// pipelining is safe and a dropped submit never wedges the sequence.
// If we ever fall behind (another tab on the same sender), the replay
// error names the high-water mark — resync from it.

let noncePromise: Promise<{ next: number }> | null = null;

function nonceState(): Promise<{ next: number }> {
  if (!noncePromise) {
    noncePromise = signer()
      .then((sg) =>
        fetchWithRetry(`${BASE}/api/next_nonce?sender=${sg.sender}`, { cache: "no-store" })
      )
      .then((nj) => {
        if (typeof nj.next_nonce !== "number") throw new Error("malformed next_nonce reply");
        return { next: nj.next_nonce as number };
      })
      .catch((e) => {
        noncePromise = null; // retry initialization on the next call
        throw e;
      });
  }
  return noncePromise;
}

async function takeNonce(): Promise<number> {
  const s = await nonceState();
  return s.next++;
}

async function resyncNonce(lastSeen: number): Promise<void> {
  const s = await nonceState();
  if (s.next <= lastSeen) s.next = lastSeen + 1;
}

/// Extract the "last seen: N" high-water mark from a replay rejection.
function replayLastSeen(msg: string): number | null {
  if (!/already used/i.test(msg)) return null;
  const m = msg.match(/last seen:\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

// ─── the three motions ───────────────────────────────────────────────

export async function query(method: string, argHex: string): Promise<string | bigint> {
  const j = await fetchWithRetry(`${BASE}/api/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      canister_id: BACKEND_CANISTER_ID,
      method,
      arg: argHex,
      // Anonymous: the backend never reads the caller, and an unsigned query
      // that named a sender would trip the substrate's query-sender check.
      sender: "",
    }),
  });
  if (j.status !== "success") throw new Error(j.error || "query failed");
  return decodeReply(j.reply || "");
}

// Take a nonce and sign under one queue, so requests still leave in nonce
// order: the replay filter is a high-water mark, and letting an async signature
// reorder two pipelined calls would get the lower nonce rejected forever.
let prepTail: Promise<unknown> = Promise.resolve();
function prepareCall(method: string, argHex: string): Promise<string> {
  const body = prepTail.then(async () => {
    const sg = await signer();
    const nonce = await takeNonce();
    const signature = await signCall(sg, method, argHex, nonce);
    return JSON.stringify({
      canister_id: BACKEND_CANISTER_ID,
      method,
      arg: argHex,
      sender: sg.sender,
      nonce,
      signature,
    });
  });
  prepTail = body.then(
    () => undefined,
    () => undefined
  );
  return body;
}

async function submitCall(method: string, argHex: string): Promise<any> {
  const body = await prepareCall(method, argHex);
  // The submit itself is deliberately NOT retried on a transient: a retry
  // after a submit that actually landed would execute the update twice.
  const r = await fetch(`${BASE}/api/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const text = await r.text();
  if (!r.ok && isTransient(r.status, text)) {
    throw new Error("the network is briefly unreachable — please try again");
  }
  return JSON.parse(text);
}

export async function call(method: string, argHex: string): Promise<string | bigint> {
  let j = await submitCall(method, argHex);

  // Submit-time replay rejection: the call did NOT execute, so
  // re-submitting with a resynced nonce is safe.
  if (!j.queued && typeof j.error === "string") {
    const seen = replayLastSeen(j.error);
    if (seen !== null) {
      await resyncNonce(seen);
      j = await submitCall(method, argHex);
    }
  }

  if (!j.queued || !j.message_hash) throw new Error(j.error || "call rejected");
  try {
    return await pollReceipt(j.message_hash);
  } catch (e) {
    // On this substrate a replay rejection can also surface at EXECUTION
    // (the submit queues, the receipt carries the error). The call did
    // not run — retry once with a resynced nonce.
    const msg = e instanceof Error ? e.message : String(e);
    const seen = replayLastSeen(msg);
    if (seen === null) throw e;
    await resyncNonce(seen);
    const j2 = await submitCall(method, argHex);
    if (!j2.queued || !j2.message_hash) throw new Error(j2.error || "call rejected");
    return pollReceipt(j2.message_hash);
  }
}

/// Submit an update and return as soon as it is QUEUED — no receipt
/// polling. For high-frequency writes where the next value supersedes
/// this one anyway (multiplayer position posts, presence heartbeats):
/// waiting ~1s of finalization per call would serialize the stream down
/// to a crawl, and a lost message is repaired by the next one.
export async function callFireAndForget(method: string, argHex: string): Promise<void> {
  let j = await submitCall(method, argHex);
  if (!j.queued && typeof j.error === "string") {
    const seen = replayLastSeen(j.error);
    if (seen !== null) {
      await resyncNonce(seen);
      j = await submitCall(method, argHex);
    }
  }
  if (!j.queued) throw new Error(j.error || "call rejected");
}

async function pollReceipt(hashHex: string): Promise<string | bigint> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const j = await fetchWithRetry(`${BASE}/api/receipt?hash=${hashHex}`);
      if (j.found) {
        if (j.status === "success") return decodeReply(j.reply || "");
        throw new Error(j.error || "call failed on chain");
      }
    } catch (e) {
      // Execution errors are terminal; transport noise is not. Receipts
      // are sticky-routed to the validator that took the call, so a 502
      // storm here usually means THAT validator is sick while the call
      // itself already executed via consensus — giving up early turns a
      // healthy update into a phantom failure. Ride out transients all
      // the way to the deadline.
      const msg = e instanceof Error ? e.message : String(e);
      const isExecutionError = !/unreachable|HTTP 5\d\d|malformed reply|network/i.test(msg);
      if (isExecutionError) throw e;
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error("timed out waiting for the chain's receipt");
}
