/*
 * Memphis passkey sign-in client (browser, no framework).
 *
 * Talks to:
 *   POST /api/call                    (boundary passthrough → validator /api/call)
 *   GET  /api/receipt?hash=<hex>      (boundary passthrough → validator /api/receipt)
 *   POST /api/v1/canister/921/query   (boundary query passthrough)
 *
 * Surface exposed at window.MemphisPasskey:
 *   register(name)               -> { name, anchor_id_hex, session_token_hex, expires_at_ns, display_tag }
 *   signIn(name)                 -> { name, anchor_id_hex, session_token_hex, expires_at_ns, display_tag }
 *   signInOrRegister(name)       -> auto-decide via anchor_for_name lookup
 *   whoami(session_token_hex)    -> { anchor_id_hex, expires_at_ns, display_tag }
 *   lookupName(name)             -> principal hex or null
 *   loadSession()                -> { name, anchor_id_hex, session_token_hex, expires_at_ns, display_tag } | null
 *   saveSession(session)
 *   clearSession()               -> localStorage-only (legacy; does not revoke server-side)
 *   signOut()                    -> async; calls end_session on canister, then clearSession()
 *   resumePendingRegistration(name) -> session | null; finishes a registration this browser
 *                                   started and did not confirm (no new passkey prompt)
 *   pendingRegistration()        -> { name, stage, at } | null
 *   onProgress(cb)               -> stage text while a step waits on the network or the device
 *   signInDiscoverable()         -> session; the passkey on this device chooses the identity,
 *                                   no handle typed (canister capability "discoverable_authentication")
 *   capabilities() / hasCapability(name) -> what the canister lists beyond the original surface
 *   beginDeviceLink(origin) / deviceLinkInfo(link) / claimDeviceLink(link)
 *                                -> a computer signed in from a phone (capability "device_link")
 *   approveDeviceLink(link, code) -> the phone's half of it
 *
 * A handle sign-in offers only that identity's passkeys when the canister
 * lists "credentials_for_anchor".
 *
 * The Memphis canister is at cid 921; RP_ID matches the page's origin
 * (memphis.mercaturaforum.com).
 *
 * REGISTRATION TAKES SEVERAL FACTORS: a device passkey, a second passkey and
 * a recovery phrase, or, where the canister lists "signup_two_factors", a
 * device passkey and the recovery phrase. `register(name)` below
 * sends ONE and is kept only for a canister that still accepts that; the
 * identity contract refuses it with
 * `InvariantViolation { id = "INV-MEM-1"; details = ... }` (a different
 * variant from InsufficientFactors). Drive a signup through
 * beginRegistrationChallenge + buildDeviceFactor x2 + buildRecoveryFactor +
 * registerWithFactors, which is what the connect broker and every example do.
 * `recovery.js` must be loaded alongside this file for the phrase factor.
 */
(function (global) {
    "use strict";

    const MEMPHIS_CID = 921;
    // Read while this file runs, the only time document.currentScript names it:
    // the signing fallback below is loaded from beside this file.
    const SCRIPT_SRC = (typeof document !== "undefined" && document.currentScript && document.currentScript.src) || "";
    const BOUNDARY = location.origin.includes("memphis.mercaturaforum.com")
        ? ""
        : "https://memphis.mercaturaforum.com";
    const RP_ID = "memphis.mercaturaforum.com";

    // ─── credential algorithms ─────────────────────────────────────────────
    // The list offered to the authenticator is exactly what the canister
    // verifies, read from its `algorithms()` query (ES256, EdDSA, RS256 in
    // that order since the algorithm-coverage change). A canister without the
    // query (an older build) verifies ES256 only, so the list falls back to
    // ES256. Offering an algorithm the verifier cannot check would let an
    // authenticator mint a credential that fails at the end of the ceremony.
    const ALG_NAMES = { "-7": "ES256 (P-256)", "-8": "EdDSA (Ed25519)", "-257": "RS256 (RSA)" };
    let algsPromise = null;
    function supportedAlgorithms() {
        if (algsPromise) return algsPromise;
        algsPromise = (async function () {
            try {
                // Candid reply: DIDL header, one vec int64 argument.
                const reply = await memphisQuery("algorithms", new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0x00, 0x00]));
                const u8 = reply instanceof Uint8Array ? reply : new Uint8Array(reply);
                // Skip "DIDL", the type table (one vec of int64), the arg types; then the count.
                let off = 4;
                const [tcount, a1] = readUleb(u8, off); off = a1;
                for (let i = 0; i < Number(tcount); i++) { const [, a2] = readSleb(u8, off); off = a2; const [, a3] = readSleb(u8, off); off = a3; }
                const [acount, a4] = readUleb(u8, off); off = a4;
                for (let i = 0; i < Number(acount); i++) { const [, a5] = readSleb(u8, off); off = a5; }
                const [n, a6] = readUleb(u8, off); off = a6;
                const out = [];
                for (let i = 0; i < Number(n); i++) {
                    let v = 0n;
                    for (let b = 0; b < 8; b++) v |= BigInt(u8[off + b]) << BigInt(8 * b);
                    if (v >= (1n << 63n)) v -= (1n << 64n);
                    out.push(Number(v)); off += 8;
                }
                return out.length ? out : [-7];
            } catch (_) {
                return [-7];
            }
        })();
        return algsPromise;
    }
    async function pubKeyCredParams() {
        const algs = await supportedAlgorithms();
        return algs.map(alg => ({ type: "public-key", alg }));
    }
    function unsupportedAuthenticatorMessage(algs) {
        const names = algs.map(a => ALG_NAMES[String(a)] || String(a)).join(", ");
        return "This authenticator could not create a passkey with any algorithm this service accepts (" + names + "). Use a phone, a platform passkey or a security key.";
    }

    // ─── tiny utilities ────────────────────────────────────────────────────
    function bytesToHex(u8) {
        let s = "";
        for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, "0");
        return s;
    }
    function hexToBytes(hex) {
        if (hex.length & 1) throw new Error("odd-length hex");
        const out = new Uint8Array(hex.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
        return out;
    }
    function concat(...arrs) {
        let total = 0;
        for (const a of arrs) total += a.length;
        const out = new Uint8Array(total);
        let off = 0;
        for (const a of arrs) { out.set(a, off); off += a.length; }
        return out;
    }
    function randomBytes(n) {
        const u = new Uint8Array(n);
        crypto.getRandomValues(u);
        return u;
    }
    const utf8 = new TextEncoder();
    const utf8d = new TextDecoder();

    // ─── LEB128 ────────────────────────────────────────────────────────────
    function uleb(n) {
        if (typeof n === "number") n = BigInt(n);
        const out = [];
        while (true) {
            let b = Number(n & 0x7fn);
            n >>= 7n;
            if (n === 0n) { out.push(b); return out; }
            out.push(b | 0x80);
        }
    }
    function sleb(n) {
        if (typeof n === "number") n = BigInt(n);
        const out = [];
        while (true) {
            let b = Number(n & 0x7fn);
            const sign = (b & 0x40) !== 0;
            n >>= 7n;
            if ((n === 0n && !sign) || (n === -1n && sign)) { out.push(b); return out; }
            out.push(b | 0x80);
        }
    }
    function readUleb(u8, off) {
        let r = 0n, shift = 0n, b;
        do {
            b = u8[off++];
            r |= BigInt(b & 0x7f) << shift;
            shift += 7n;
        } while (b & 0x80);
        return [r, off];
    }
    function readSleb(u8, off) {
        let r = 0n, shift = 0n, b;
        while (true) {
            b = u8[off++];
            r |= BigInt(b & 0x7f) << shift;
            shift += 7n;
            if ((b & 0x80) === 0) {
                if (shift < 64n && (b & 0x40)) r |= -(1n << shift);
                return [r, off];
            }
        }
    }

    // ─── Candid: a hand-written builder targeting only the shapes we need ──
    //
    // We emit a self-contained type table per call. For multi-arg methods we
    // build several arg type entries. This is the Candid 0.x wire format.
    //
    //   T_text       = sleb(-15)
    //   T_blob       = sleb(-19) sleb(-5)         ; vec nat8
    //   T_nat64      = sleb(-8)
    //   T_record(fs) = sleb(-20) uleb(count) (uleb(hash) sleb(type)){count}
    //   T_vec(t)     = sleb(-19) sleb(t)
    //
    // For arg encoding:
    //   text   : uleb(len) bytes
    //   blob   : uleb(len) bytes
    //   nat64  : 8 little-endian bytes
    //   record : each field in hash-sorted order
    //   vec    : uleb(len) then each element
    function candidFieldHash(name) {
        let h = 0n;
        for (const c of utf8.encode(name)) h = (h * 223n + BigInt(c)) & 0xffffffffn;
        return Number(h);
    }
    const TY = { TEXT: -15, BLOB_BYTES: -5, OPT: -18, VEC: -19, RECORD: -20, NAT64: -8 };

    // A FactorRegistration / FactorAssertion record shares the same field set
    // (with one extra field on registration).
    const FACTOR_REG_FIELDS = [
        // name -> primitive type code for the field's value
        ["credential_id", "blob"],
        ["cose_pub_key_bytes", "blob"],
        ["authenticator_data", "blob"],
        ["client_data_json", "blob"],
        ["signature", "blob"],
    ];
    const FACTOR_ASSERT_FIELDS = [
        ["credential_id", "blob"],
        ["authenticator_data", "blob"],
        ["client_data_json", "blob"],
        ["signature", "blob"],
    ];

    // Encode `(vec FactorRegistration)`. Three type-table entries: T0 is
    // `vec nat8` (blob), T1 is the record whose fields ALL reference T0,
    // T2 is `vec T1`. Field type-refs in T1 are POSITIVE-SLEB type-table
    // indices, not inline `vec nat8` opcodes, Candid forbids compound
    // types (vec, opt, record, variant) appearing inline at a field's
    // type-ref position; they MUST appear in the type table and the
    // field references the index.
    function encVecFactorRegistration(factors) {
        // Blob fields plus the optional `kind : opt FactorKindArg`, which
        // marks a signup factor as the recovery phrase (absent means WebAuthn).
        // A canister that predates the field skips it per Candid width
        // subtyping, so this encoding is safe against an older build.
        const KIND_ORDER = ["WebAuthn", "RecoveryPhrase"]
            .map(n => ({ name: n, hash: candidFieldHash(n) }))
            .sort((a, b) => a.hash - b.hash);
        const sorted = FACTOR_REG_FIELDS
            .map(([n, t]) => ({ name: n, hash: candidFieldHash(n), t }))
            .concat([{ name: "kind", hash: candidFieldHash("kind"), t: "optkind" }])
            .sort((a, b) => a.hash - b.hash);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(5));
        // T0 = vec nat8 (blob)
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        // T1 = variant { kinds → null }
        out.push(...sleb(-21));
        out.push(...uleb(KIND_ORDER.length));
        for (const k of KIND_ORDER) {
            out.push(...uleb(k.hash));
            out.push(...sleb(-1)); // null payload
        }
        // T2 = opt T1
        out.push(...sleb(TY.OPT));
        out.push(...sleb(1));
        // T3 = record { blob fields → T0, kind → T2 }
        out.push(...sleb(TY.RECORD));
        out.push(...uleb(sorted.length));
        for (const f of sorted) {
            out.push(...uleb(f.hash));
            out.push(...sleb(f.t === "optkind" ? 2 : 0));
        }
        // T4 = vec T3
        out.push(...sleb(TY.VEC));
        out.push(...sleb(3));
        // 1 arg of type T4
        out.push(...uleb(1));
        out.push(...sleb(4));
        // value
        out.push(...uleb(factors.length));
        for (const f of factors) {
            for (const fd of sorted) {
                if (fd.t === "optkind") {
                    const k = f.kind;
                    if (k == null) { out.push(0x00); continue; }
                    const idx = KIND_ORDER.findIndex(e => e.name === k);
                    if (idx < 0) throw new Error("unknown factor kind " + k);
                    out.push(0x01);
                    out.push(...uleb(idx));
                    continue;
                }
                const v = f[fd.name];
                if (!(v instanceof Uint8Array)) throw new Error("factor field " + fd.name + " must be Uint8Array");
                out.push(...uleb(v.length));
                for (const b of v) out.push(b);
            }
        }
        return new Uint8Array(out);
    }

    // Encode `(FactorAssertion)`. Two type-table entries: T0 is
    // `vec nat8` (blob), T1 is the record whose fields ALL reference T0.
    // Same rule as encVecFactorRegistration: compound types live in the
    // type table; field type-refs are positive-sleb indices.
    function encFactorAssertion(assertion) {
        const sorted = FACTOR_ASSERT_FIELDS
            .map(([n, t]) => ({ name: n, hash: candidFieldHash(n), t }))
            .sort((a, b) => a.hash - b.hash);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(2));
        // T0 = vec nat8 (blob)
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        // T1 = record { fields → T0 }
        out.push(...sleb(TY.RECORD));
        out.push(...uleb(sorted.length));
        for (const f of sorted) {
            out.push(...uleb(f.hash));
            out.push(...sleb(0)); // type ref → T0
        }
        // 1 arg of type T1
        out.push(...uleb(1));
        out.push(...sleb(1));
        for (const fd of sorted) {
            const v = assertion[fd.name];
            if (!(v instanceof Uint8Array)) throw new Error("assertion field " + fd.name + " must be Uint8Array");
            out.push(...uleb(v.length));
            for (const b of v) out.push(b);
        }
        return new Uint8Array(out);
    }

    // Encode `(blob)` single arg.
    function encBlob(bytes) {
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(1));
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        out.push(...uleb(1));
        out.push(...sleb(0));
        out.push(...uleb(bytes.length));
        for (const b of bytes) out.push(b);
        return new Uint8Array(out);
    }

    // Encode `(text)` single arg.
    function encText(s) {
        const bytes = utf8.encode(s);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(0));
        out.push(...uleb(1));
        out.push(...sleb(TY.TEXT));
        out.push(...uleb(bytes.length));
        for (const b of bytes) out.push(b);
        return new Uint8Array(out);
    }


    // Encode `(blob, text, nat64)` for issue_scoped_session.
    function encScopedSessionArgs(token, origin, ttlNs) {
        const tokenBytes = token instanceof Uint8Array ? token : hexToBytes(token);
        const originBytes = utf8.encode(origin);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(1));
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        out.push(...uleb(3));
        out.push(...sleb(0));
        out.push(...sleb(TY.TEXT));
        out.push(...sleb(TY.NAT64));
        out.push(...uleb(tokenBytes.length));
        for (const b of tokenBytes) out.push(b);
        out.push(...uleb(originBytes.length));
        for (const b of originBytes) out.push(b);
        const v = BigInt(ttlNs);
        for (let i = 0n; i < 8n; i++) out.push(Number((v >> (i * 8n)) & 0xffn));
        return new Uint8Array(out);
    }

    // Encode `(blob, text)` for issue_refresh / exchange_refresh. Same shape as
    // encScopedSessionArgs without the ttl: the canister owns the lifetimes, so
    // there is nothing for a client to ask for and nothing it could inflate.
    function encBlobTextArgs(token, text) {
        const tokenBytes = token instanceof Uint8Array ? token : hexToBytes(token);
        const textBytes = utf8.encode(text);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(1));
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        out.push(...uleb(2));
        out.push(...sleb(0));
        out.push(...sleb(TY.TEXT));
        out.push(...uleb(tokenBytes.length));
        for (const b of tokenBytes) out.push(b);
        out.push(...uleb(textBytes.length));
        for (const b of textBytes) out.push(b);
        return new Uint8Array(out);
    }

    // Encode `(blob, text, FactorAssertion)` for approve_device_link. Same type
    // table as encFactorAssertion: T0 = blob, T1 = the record over T0.
    function encLinkApprovalArgs(linkId, code, assertion) {
        const sorted = FACTOR_ASSERT_FIELDS
            .map(([n, t]) => ({ name: n, hash: candidFieldHash(n), t }))
            .sort((a, b) => a.hash - b.hash);
        const codeBytes = utf8.encode(code);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(2));
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        out.push(...sleb(TY.RECORD));
        out.push(...uleb(sorted.length));
        for (const f of sorted) {
            out.push(...uleb(f.hash));
            out.push(...sleb(0));
        }
        // 3 args: T0, text, T1
        out.push(...uleb(3));
        out.push(...sleb(0));
        out.push(...sleb(TY.TEXT));
        out.push(...sleb(1));
        out.push(...uleb(linkId.length));
        for (const b of linkId) out.push(b);
        out.push(...uleb(codeBytes.length));
        for (const b of codeBytes) out.push(b);
        for (const fd of sorted) {
            const v = assertion[fd.name];
            if (!(v instanceof Uint8Array)) throw new Error("assertion field " + fd.name + " must be Uint8Array");
            out.push(...uleb(v.length));
            for (const b of v) out.push(b);
        }
        return new Uint8Array(out);
    }

    // Encode `(blob, text, text, nat64)` for claim_name.
    function encClaimNameArgs(token, name, origin, version) {
        const tokenBytes = token instanceof Uint8Array ? token : hexToBytes(token);
        const nameBytes = utf8.encode(name);
        const originBytes = utf8.encode(origin);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        // T0 = blob (vec nat8)
        out.push(...uleb(1));
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        // 4 args: T0, text, text, nat64
        out.push(...uleb(4));
        out.push(...sleb(0));
        out.push(...sleb(TY.TEXT));
        out.push(...sleb(TY.TEXT));
        out.push(...sleb(TY.NAT64));
        // value: blob
        out.push(...uleb(tokenBytes.length));
        for (const b of tokenBytes) out.push(b);
        // value: text name
        out.push(...uleb(nameBytes.length));
        for (const b of nameBytes) out.push(b);
        // value: text origin
        out.push(...uleb(originBytes.length));
        for (const b of originBytes) out.push(b);
        // value: nat64 (LE)
        const v = BigInt(version);
        for (let i = 0n; i < 8n; i++) out.push(Number((v >> (i * 8n)) & 0xffn));
        return new Uint8Array(out);
    }

    // ─── Candid: small reply decoder that walks the wire format ────────────
    //
    // We don't build a general decoder; instead, each reply shape has a
    // dedicated routine that knows what to expect. This keeps the parser
    // small and easy to audit.

    function skipTypeTable(u8, off) {
        // We don't *use* the type table for the value walker, the canister
        // emits a well-known shape per method, but we have to advance past
        // it. Each type def is a sleb followed by a variable structure.
        const [tts, a1] = readUleb(u8, off); off = a1;
        for (let i = 0n; i < tts; i++) {
            const [code, a2] = readSleb(u8, off); off = a2;
            if (code === -20n || code === -21n) {
                // record / variant: uleb count, then (hash sleb, type-ref sleb) pairs
                const [cnt, a3] = readUleb(u8, off); off = a3;
                for (let j = 0n; j < cnt; j++) {
                    const [_h, a4] = readUleb(u8, off); off = a4;
                    const [_t, a5] = readSleb(u8, off); off = a5;
                }
            } else if (code === -18n || code === -19n) {
                // opt / vec: one inner type-ref
                const [_t, a3] = readSleb(u8, off); off = a3;
            } else if (code === -22n) {
                // func: arg-vec, ret-vec, ann-vec, we don't expect these
                throw new Error("func type unexpected");
            } else if (code === -23n) {
                throw new Error("service type unexpected");
            }
            // primitive (-1..-15) and references take no further bytes
        }
        // arg count + arg type refs
        const [args, a6] = readUleb(u8, off); off = a6;
        for (let i = 0n; i < args; i++) {
            const [_t, a7] = readSleb(u8, off); off = a7;
        }
        return off;
    }

    function expectDidlMagic(u8) {
        if (u8.length < 4 || u8[0] !== 0x44 || u8[1] !== 0x49 || u8[2] !== 0x44 || u8[3] !== 0x4c) {
            throw new Error("reply missing DIDL magic");
        }
        return 4;
    }

    // Decode a `variant { Ok : blob; Err : MemphisError }` reply where Ok is blob.
    function decodeResultBlob(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag === 0n) {
            const [len, a2] = readUleb(replyBytes, off); off = a2;
            return { ok: replyBytes.slice(off, off + Number(len)) };
        }
        return { err: extractErrorTag(replyBytes, off, tag) };
    }

    // Decode a `variant { Ok; Err : MemphisError }` reply where Ok carries no
    // payload (used by end_session). Returns { ok: true } or { err: {...} }.
    function decodeResultEmpty(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag === 0n) return { ok: true };
        return { err: extractErrorTag(replyBytes, off, tag) };
    }

    // Decode a `variant { Ok : record { anchor_id : blob; session_token : blob; expires_at_ns : nat64 }; Err : MemphisError }`.
    // We rely on the canister always emitting fields in hash-sorted order
    // (Candid mandates this); the actual hashes are:
    //   anchor_id      = candidFieldHash("anchor_id")      = 0x00B2D8B8 = 11721912
    //   session_token  = candidFieldHash("session_token")  = ...
    //   expires_at_ns  = candidFieldHash("expires_at_ns")  = ...
    // We compute the three hashes, sort them, and decode in that order.
    function decodeResultRecordReg(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag === 0n) {
            const order = sortedFieldOrder([
                ["anchor_id", "blob"],
                ["session_token", "blob"],
                ["expires_at_ns", "nat64"],
                ["display_tag", "text"],
            ]);
            const rec = {};
            for (const fd of order) {
                if (fd.t === "blob") {
                    const [len, ax] = readUleb(replyBytes, off); off = ax;
                    rec[fd.name] = replyBytes.slice(off, off + Number(len));
                    off += Number(len);
                } else if (fd.t === "nat64") {
                    let v = 0n;
                    for (let i = 0n; i < 8n; i++) v |= BigInt(replyBytes[off + Number(i)]) << (i * 8n);
                    rec[fd.name] = v;
                    off += 8;
                } else if (fd.t === "text") {
                    const [len, ax] = readUleb(replyBytes, off); off = ax;
                    rec[fd.name] = utf8d.decode(replyBytes.slice(off, off + Number(len)));
                    off += Number(len);
                }
            }
            return { ok: rec };
        }
        return { err: extractErrorTag(replyBytes, off, tag) };
    }

    function decodeResultRecordAuth(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag === 0n) {
            const order = sortedFieldOrder([
                ["session_token", "blob"],
                ["expires_at_ns", "nat64"],
            ]);
            const rec = {};
            for (const fd of order) {
                if (fd.t === "blob") {
                    const [len, ax] = readUleb(replyBytes, off); off = ax;
                    rec[fd.name] = replyBytes.slice(off, off + Number(len));
                    off += Number(len);
                } else if (fd.t === "nat64") {
                    let v = 0n;
                    for (let i = 0n; i < 8n; i++) v |= BigInt(replyBytes[off + Number(i)]) << (i * 8n);
                    rec[fd.name] = v;
                    off += 8;
                }
            }
            return { ok: rec };
        }
        return { err: extractErrorTag(replyBytes, off, tag) };
    }

    // Decode `variant { Ok : record {...}; Err : MemphisError }` for any field
    // list. The two decoders above are this function with their field lists
    // inlined; new records use this rather than growing a third copy.
    // Candid mandates hash-sorted field order on the wire, which is what
    // sortedFieldOrder reproduces, the declaration order here is irrelevant.
    function decodeResultRecordFields(replyBytes, fields) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag !== 0n) return { err: extractErrorTag(replyBytes, off, tag) };
        const rec = {};
        for (const fd of sortedFieldOrder(fields)) {
            if (fd.t === "blob") {
                const [len, ax] = readUleb(replyBytes, off); off = ax;
                rec[fd.name] = replyBytes.slice(off, off + Number(len));
                off += Number(len);
            } else if (fd.t === "nat64") {
                let v = 0n;
                for (let i = 0n; i < 8n; i++) v |= BigInt(replyBytes[off + Number(i)]) << (i * 8n);
                rec[fd.name] = v;
                off += 8;
            } else if (fd.t === "text") {
                const [len, ax] = readUleb(replyBytes, off); off = ax;
                rec[fd.name] = utf8d.decode(replyBytes.slice(off, off + Number(len)));
                off += Number(len);
            }
        }
        return { ok: rec };
    }

    // Read one record field value at `off`: blob, text, nat64, bool, or
    // opt text. Returns [value, newOff].
    function readFieldValue(u8, off, t) {
        if (t === "blob" || t === "text") {
            const [len, ax] = readUleb(u8, off); off = ax;
            const bytes = u8.slice(off, off + Number(len));
            return [t === "text" ? utf8d.decode(bytes) : bytes, off + Number(len)];
        }
        if (t === "nat64") {
            let v = 0n;
            for (let i = 0n; i < 8n; i++) v |= BigInt(u8[off + Number(i)]) << (i * 8n);
            return [v, off + 8];
        }
        if (t === "bool") return [u8[off] === 1, off + 1];
        if (t === "opttext") {
            if (u8[off] === 0) return [null, off + 1];
            return readFieldValue(u8, off + 1, "text");
        }
        throw new Error("unsupported field type " + t);
    }

    // Decode `variant { Ok : record {...}; Err }` whose fields may also be bool
    // or opt text (the device-link records).
    function decodeResultRecordAny(replyBytes, fields) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag !== 0n) return { err: extractErrorTag(replyBytes, off, tag) };
        const rec = {};
        for (const fd of sortedFieldOrder(fields)) {
            const [v, next] = readFieldValue(replyBytes, off, fd.t);
            rec[fd.name] = v; off = next;
        }
        return { ok: rec };
    }

    // Decode `(opt record {...})`: null when absent.
    function decodeOptRecord(replyBytes, fields) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        if (replyBytes[off++] === 0) return null;
        const rec = {};
        for (const fd of sortedFieldOrder(fields)) {
            const [v, next] = readFieldValue(replyBytes, off, fd.t);
            rec[fd.name] = v; off = next;
        }
        return rec;
    }

    // Decode `(vec blob)`, credentials_for_anchor.
    function decodeVecBlob(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [n, a] = readUleb(replyBytes, off); off = a;
        const out = [];
        for (let i = 0; i < Number(n); i++) {
            const [len, b] = readUleb(replyBytes, off); off = b;
            out.push(replyBytes.slice(off, off + Number(len))); off += Number(len);
        }
        return out;
    }

    // Decode `(opt blob)` reply for anchor_for_name / lookup_name.
    function decodeOptBlob(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const present = replyBytes[off++];
        if (present === 0) return null;
        const [len, a1] = readUleb(replyBytes, off); off = a1;
        return replyBytes.slice(off, off + Number(len));
    }

    // Decode `(variant { Ok : text; Err : MemphisError })` for claim_name.
    function decodeResultText(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag === 0n) {
            const [len, a2] = readUleb(replyBytes, off); off = a2;
            return { ok: utf8d.decode(replyBytes.slice(off, off + Number(len))) };
        }
        return { err: extractErrorTag(replyBytes, off, tag) };
    }

    // Decode `(record { value : opt blob|text; seq : nat64 })`, the seq-stamped
    // lookups. Fields travel in hash order; `seq` (5_741_471) sorts before
    // `value` (100_898_838), so the counter comes first.
    function decodeSeqLookup(replyBytes, kind) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const out = { value: null, seq: 0n };
        for (const fd of sortedFieldOrder([["seq", "nat64"], ["value", "opt"]])) {
            if (fd.t === "nat64") {
                let v = 0n;
                for (let i = 0n; i < 8n; i++) v |= BigInt(replyBytes[off + Number(i)]) << (i * 8n);
                out.seq = v; off += 8;
            } else {
                const present = replyBytes[off++];
                if (present === 1) {
                    const [len, a] = readUleb(replyBytes, off); off = a;
                    const bytes = replyBytes.slice(off, off + Number(len)); off += Number(len);
                    out.value = kind === "text" ? utf8d.decode(bytes) : bytes;
                }
            }
        }
        return out;
    }

    // Decode `(vec text)`, the capabilities list.
    function decodeVecText(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [n, a] = readUleb(replyBytes, off); off = a;
        const out = [];
        for (let i = 0; i < Number(n); i++) {
            const [len, b] = readUleb(replyBytes, off); off = b;
            out.push(utf8d.decode(replyBytes.slice(off, off + Number(len)))); off += Number(len);
        }
        return out;
    }

    function sortedFieldOrder(fields) {
        return fields.map(([n, t]) => ({ name: n, hash: candidFieldHash(n), t }))
                     .sort((a, b) => a.hash - b.hash);
    }

    // Decode the MemphisError variant payload that follows the outer Err tag.
    // Candid orders variant fields by FIELD HASH, not declaration order, the
    // previous version of this function mapped the OUTER tag through a
    // positional table and rendered every error as "NotAuthenticated". This
    // one reads the INNER variant tag and resolves it through the hash-sorted
    // name list, and decodes the payload of the carriers so the UI can show
    // the canister's actual sentence.
    const MEMPHIS_ERROR_VARIANTS = [
        "NotAuthenticated", "Unauthorized", "SessionExpired", "ChallengeExpired",
        "AnchorNotFound", "FactorNotFound", "InsufficientFactors", "DuplicateCredential",
        "InvalidArgument", "InvariantViolation", "RemovalDelayNotElapsed",
    ];
    function extractErrorTag(u8, off, tag) {
        if (Number(tag) !== 1) return { tag: Number(tag), name: "variant#" + tag };
        const order = MEMPHIS_ERROR_VARIANTS
            .map(n => ({ name: n, hash: candidFieldHash(n) }))
            .sort((a, b) => a.hash - b.hash);
        const [itag, a1] = readUleb(u8, off); off = a1;
        const entry = order[Number(itag)];
        const name = entry ? entry.name : ("error#" + itag);
        const out = { tag: 1, name };
        try {
            if (name === "InvalidArgument") {
                const [len, a2] = readUleb(u8, off); off = a2;
                out.message = utf8d.decode(u8.slice(off, off + Number(len)));
            } else if (name === "InvariantViolation") {
                // record { id : text; details : text } in hash order.
                const rec = {};
                for (const fd of sortedFieldOrder([["id", "text"], ["details", "text"]])) {
                    const [len, a2] = readUleb(u8, off); off = a2;
                    rec[fd.name] = utf8d.decode(u8.slice(off, off + Number(len)));
                    off += Number(len);
                }
                out.id = rec.id;
                out.message = rec.details;
            } else if (name === "RemovalDelayNotElapsed") {
                let v = 0n;
                for (let i = 0n; i < 8n; i++) v |= BigInt(u8[off + Number(i)]) << (i * 8n);
                out.effective_at_ns = v;
            }
        } catch (_) { /* payload decode is best-effort; the name is what matters */ }
        return out;
    }

    // ─── boundary transport ────────────────────────────────────────────────
    //
    // An update is two HTTP conversations: POST /api/call submits it and
    // answers with the message hash; GET /api/receipt?hash= is polled until the
    // chain has executed it. Between the two, the message sits in the ingress
    // pool until a block carries it, and how long that takes is the chain's
    // finality latency, which the client neither controls nor can predict.
    //
    // A budget shorter than the chain's worst finality latency turns a slow
    // confirmation into a failure the client invented: the message executes
    // anyway, the page reports an error, and for a new identity the sign-in
    // that follows finds no handle yet and offers to create one. This transport
    // waits as long as the chain can still execute the message, retries a
    // refused submission, tolerates a failed poll, reports what it is doing,
    // and when it does give up it says so with the message hash and keeps the
    // hash so a later attempt collects the reply instead of repeating the
    // write.
    //
    // Errors thrown here carry `code`:
    //   MemphisNetworkBusy       every submission attempt was refused
    //   MemphisSubmittedButLost  the call executed but its reply cannot be
    //                            fetched (the reply was lost, or the boundary
    //                            ran the same call twice and the hash we hold
    //                            is the refused duplicate)
    //   MemphisReceiptTimeout    submitted, not confirmed within the budget
    //                            (`messageHash` and `method` on the error)
    //   MemphisCanisterError     the canister refused the call (`detail`)

    // How long a submitted message is waited for. The ingress pool keeps an
    // unsigned envelope for five minutes and the passkey ceremony budget is
    // 300 s; ninety seconds is well past a healthy confirmation and well
    // inside what a slow chain can still deliver.
    const RECEIPT_BUDGET_MS = 90000;
    // Waits between submission attempts when the network refuses to take the
    // message (back-pressure, 502, 503, 429, a dropped connection). Bounded:
    // five retries, 27 s in all.
    const SUBMIT_WAITS_MS = [1000, 2000, 4000, 8000, 12000];
    const PENDING_CALL_KEY = "memphisPendingCallV1";

    // Progress text for the page that is waiting on us. The connect page and
    // the React layer render it; a page that never registers a callback loses
    // nothing.
    let progressCb = null;
    function onProgress(cb) { progressCb = (typeof cb === "function") ? cb : null; }
    function emitProgress(text) { try { if (progressCb) progressCb(text); } catch (_) {} }

    function typedError(code, message, extra) {
        const e = new Error(message);
        e.code = code;
        if (extra) for (const k of Object.keys(extra)) e[k] = extra[k];
        return e;
    }

    // The last call that was submitted and not confirmed, so the next attempt
    // can collect its reply rather than submit the same write again. One slot:
    // the flows here never have two writes in flight.
    function rememberPendingCall(method, hash) {
        try { localStorage.setItem(PENDING_CALL_KEY, JSON.stringify({ method, hash, at: Date.now() })); } catch (_) {}
    }
    function loadPendingCall(method) {
        try {
            const raw = localStorage.getItem(PENDING_CALL_KEY);
            if (!raw) return null;
            const p = JSON.parse(raw);
            if (!p || !p.hash || (method && p.method !== method)) return null;
            // Past the pool's five-minute life the message can no longer execute.
            if (!p.at || Date.now() - p.at > 5 * 60 * 1000) { clearPendingCall(); return null; }
            return p;
        } catch (_) { return null; }
    }
    function clearPendingCall() { try { localStorage.removeItem(PENDING_CALL_KEY); } catch (_) {} }

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    // ─── signed transport (INV-SENDER-AUTH, V150) ──────────────────────────
    // The chain refuses an unsigned call that names a sender. Every update here
    // is signed by an Ed25519 key made for that one message: the sender is the
    // key's public key and nonce 0 is its first and only nonce. A resubmission
    // of the same message carries the same sender and signature, so the
    // replay checks below keep working unchanged. Memphis authenticates with
    // the WebAuthn proofs in the argument, never with the caller, so a
    // throwaway key means for the canister exactly what the random sender it
    // replaces meant. The browser's own Ed25519 (WebCrypto) signs where it
    // exists; elsewhere the audited noble-ed25519 file shipped beside this one
    // is loaded once, on first use.
    const NOBLE_ED25519_FILE = "noble-ed25519-3.1.0.js";
    function u32be(n) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, n);
        return b;
    }
    function u64be(n) {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigUint64(0, BigInt(n));
        return b;
    }
    function lenPrefixed(b) { return concat(u32be(b.length), b); }
    // egypt-state message.rs IngressMessage::signing_payload() for a Call (tag 0x02).
    function callSigningPayload(canisterId, method, argBytes, senderBytes, nonce) {
        return concat(utf8.encode("egypt-l1-ingress-v1"), Uint8Array.of(0x02), u64be(canisterId),
            lenPrefixed(utf8.encode(method)), lenPrefixed(argBytes), lenPrefixed(senderBytes), u64be(nonce));
    }
    let webCryptoEd25519 = true;
    async function webCryptoKeyPair() {
        if (!webCryptoEd25519) return null;
        try {
            return await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign"]);
        } catch (_) {
            webCryptoEd25519 = false;
            return null;
        }
    }
    let noblePromise = null;
    function loadNoble() {
        if (!noblePromise) {
            noblePromise = SCRIPT_SRC
                ? import(new URL(NOBLE_ED25519_FILE, SCRIPT_SRC).href)
                : Promise.reject(new Error("the page did not load passkey.js from a URL"));
            noblePromise.catch(() => { noblePromise = null; });
        }
        return noblePromise;
    }
    // { senderHex, signatureHex } for one Call to `canisterId`, signed by a new key.
    async function signCall(canisterId, method, argBytes) {
        const kp = await webCryptoKeyPair();
        if (kp) {
            const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
            const payload = callSigningPayload(canisterId, method, argBytes, pub, 0);
            const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, payload));
            return { senderHex: bytesToHex(pub), signatureHex: bytesToHex(sig) };
        }
        let ed;
        try {
            ed = await loadNoble();
        } catch (e) {
            throw typedError("MemphisUnsupportedBrowser",
                "This browser cannot sign the request: it has no Ed25519, and the signing library (" + NOBLE_ED25519_FILE + ") did not load.",
                { method, detail: e && e.message ? e.message : String(e) });
        }
        const sk = ed.utils.randomSecretKey();
        const pub = await ed.getPublicKeyAsync(sk);
        const sig = await ed.signAsync(callSigningPayload(canisterId, method, argBytes, pub, 0), sk);
        return { senderHex: bytesToHex(pub), signatureHex: bytesToHex(sig) };
    }

    // Whether the sender's first message has executed. The chain keeps one
    // nonce per sender; every call here uses a fresh sender with nonce 0, so
    // `next_nonce > 0` means "already executed", which is exactly what a
    // resubmission must not repeat. Answered by one node, so a "0" can be a
    // node that has not executed yet; the execution-time replay check is the
    // backstop (see the receipt loop).
    async function senderExecuted(senderHex) {
        try {
            const r = await fetch(BOUNDARY + "/api/next_nonce?sender=" + senderHex).then(x => x.json());
            return Number(r && r.next_nonce) > 0;
        } catch (_) { return false; }
    }

    // Submit once. Returns { hash } or { refused: <why> } for a refusal worth
    // retrying; throws for a definite error.
    async function submitOnce(method, argHex, signed) {
        let res, body;
        try {
            res = await fetch(BOUNDARY + "/api/call", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    canister_id: MEMPHIS_CID, method, arg: argHex,
                    sender: signed.senderHex, nonce: 0, signature: signed.signatureHex,
                }),
            });
            body = await res.json().catch(() => ({}));
        } catch (e) {
            return { refused: "network: " + (e && e.message ? e.message : String(e)) };
        }
        const err = body && typeof body.error === "string" ? body.error : "";
        if (res.status === 429 || res.status === 502 || res.status === 503 || /backpressure/i.test(err)) {
            return { refused: err || ("HTTP " + res.status) };
        }
        if (err) throw typedError("MemphisCanisterError", "call: " + err, { detail: err, method });
        if (!body || !body.message_hash) throw typedError("MemphisCanisterError", "call: missing message_hash in response", { method });
        return { hash: body.message_hash };
    }

    // Poll one receipt until the budget runs out. Returns the reply bytes;
    // throws MemphisCanisterError / MemphisSubmittedButLost; returns null when
    // the budget is exhausted without an answer.
    async function pollReceipt(method, hash, budgetMs) {
        const t0 = Date.now();
        let wait = 150, lastLifecycle = "submitted", saidSlow = false, saidVerySlow = false;
        while (Date.now() - t0 < budgetMs) {
            await sleep(wait);
            wait = Math.min(2000, Math.round(wait * 1.5));
            let rec = null;
            try {
                const r = await fetch(BOUNDARY + "/api/receipt?hash=" + hash);
                rec = await r.json().catch(() => null);
            } catch (_) { rec = null; }
            // A poll that fails, or a node that has not seen the message
            // (`unknown`), says nothing about the message: keep polling.
            if (rec && rec.lifecycle) lastLifecycle = rec.lifecycle;
            if (rec && rec.status === "success" && rec.reply) return hexToBytes(rec.reply);
            if (rec && rec.status === "error") {
                const detail = rec.error || "unknown";
                if (/replay: nonce/i.test(detail)) {
                    throw typedError("MemphisSubmittedButLost",
                        "The network ran this call but its reply could not be collected (" + method + ").",
                        { method, messageHash: hash, detail });
                }
                throw typedError("MemphisCanisterError", "canister error: " + detail, { method, messageHash: hash, detail });
            }
            const elapsed = Date.now() - t0;
            if (elapsed > 5000 && !saidSlow) { saidSlow = true; emitProgress("The network is confirming this step, it can take a little longer than usual."); }
            if (elapsed > 20000 && !saidVerySlow) { saidVerySlow = true; emitProgress("Still confirming. The chain is slow right now; this page keeps waiting for up to a minute and a half."); }
        }
        return null;
    }

    // `opts.remember === false`: a call nothing would ever resume (the device
    // link) is not recorded as the pending call, so it cannot displace or clear
    // the record of a registration still waiting on the network.
    async function memphisCallAwait(method, argBytes, opts) {
        const remember = !(opts && opts.remember === false);
        const argHex = bytesToHex(argBytes);
        // A fresh sender per message, otherwise the per-(sender, nonce) replay
        // set rejects the second call from the same sender. The sender is the
        // public key of a key made for this message (see "signed transport");
        // every resubmission below sends the same signed message.
        const signed = await signCall(MEMPHIS_CID, method, argBytes);
        const sender = signed.senderHex;
        let hash = null, lastRefusal = null;
        for (let attempt = 0; ; attempt++) {
            const r = await submitOnce(method, argHex, signed);
            if (r.hash) { hash = r.hash; break; }
            lastRefusal = r.refused;
            // A refusal can arrive after a node has taken the message (the
            // boundary timed out on a reply it never relayed). Do not
            // submit the write twice: if the sender has executed, the reply is
            // gone and the caller is told so.
            if (await senderExecuted(sender)) {
                throw typedError("MemphisSubmittedButLost",
                    "The network ran this call but its reply was lost (" + method + ").", { method, detail: lastRefusal });
            }
            if (attempt >= SUBMIT_WAITS_MS.length) {
                throw typedError("MemphisNetworkBusy",
                    "The network is busy right now and did not take this request (" + method + "). Nothing was created; try again in a minute.",
                    { method, detail: lastRefusal });
            }
            emitProgress("The network is busy, retrying automatically.");
            await sleep(SUBMIT_WAITS_MS[attempt]);
        }
        if (remember) rememberPendingCall(method, hash);
        const reply = await pollReceipt(method, hash, RECEIPT_BUDGET_MS);
        if (reply) { if (remember) clearPendingCall(); return reply; }
        throw typedError("MemphisReceiptTimeout",
            "The network has not confirmed this step yet (" + method + ", " + Math.round(RECEIPT_BUDGET_MS / 1000) + " s). Nothing was lost: the request is still queued, and trying again collects its result.",
            { method, messageHash: hash });
    }

    // Collect the reply of a call that was submitted earlier and not confirmed
    // in time. Returns the reply bytes, or null when there is nothing pending
    // for `method` or it still has not executed within `budgetMs`.
    async function collectPendingCall(method, budgetMs) {
        const p = loadPendingCall(method);
        if (!p) return null;
        emitProgress("Checking whether the earlier request went through.");
        let reply = null;
        try {
            reply = await pollReceipt(method, p.hash, budgetMs || 30000);
        } catch (e) {
            // Refused or lost: the earlier call is dead, a new one may be made.
            clearPendingCall();
            return null;
        }
        if (reply) clearPendingCall();
        return reply;
    }

    function bytesToBase64(u8) {
        let s = "";
        for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
        return btoa(s);
    }
    function base64ToBytes(b64) {
        const bin = atob(b64);
        const u = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        return u;
    }
    async function memphisQuery(method, argBytes) {
        const argB64 = bytesToBase64(argBytes);
        const res = await fetch(BOUNDARY + "/api/v1/canister/" + MEMPHIS_CID + "/query", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ method, arg: argB64, sender: "" }),
        }).then(r => r.json());
        if (res.status !== "success") throw new Error("query: " + (res.error || res.status));
        if (!res.reply) throw new Error("query: empty reply");
        // /api/v1/canister/{cid}/query returns reply as base64; /api/receipt
        // (used by memphisCallAwait below) returns it as hex.
        return base64ToBytes(res.reply);
    }

    // ─── capabilities, and reads that know about writes ────────────────────
    //
    // A query is answered by whichever node the boundary picks, and a node
    // that has not yet executed a write answers as if it never happened. The
    // canister keeps a write counter, stamps it on the replies of the v2
    // methods, and reports it with every seq-stamped lookup. This client keeps
    // the highest counter it has seen this session; a lookup that answers with
    // a lower one predates something this browser already did, and is retried
    // for a bounded while before the answer is used at all.
    //
    // The canister lists what it can do in `capabilities()`; a canister without
    // the query is the original surface and every v2 path stays off, so this
    // file works against either build.
    let capsPromise = null;
    function capabilities() {
        if (capsPromise) return capsPromise;
        capsPromise = (async function () {
            try {
                return new Set(decodeVecText(await memphisQuery("capabilities", new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0x00, 0x00]))));
            } catch (_) {
                return new Set();
            }
        })();
        return capsPromise;
    }
    async function hasCapability(name) { return (await capabilities()).has(name); }

    const SEQ_KEY = "memphisSeqV1";
    function maxSeq() {
        try { const v = sessionStorage.getItem(SEQ_KEY); return v ? BigInt(v) : 0n; } catch (_) { return 0n; }
    }
    function noteSeq(seq) {
        try {
            const v = BigInt(seq);
            if (v > maxSeq()) sessionStorage.setItem(SEQ_KEY, v.toString());
        } catch (_) {}
    }
    const SEQ_RETRY_WAITS_MS = [250, 500, 1000, 2000, 4000];

    // A seq-stamped lookup. `untilPresent`: this browser knows the value
    // exists (it just wrote it), so a miss is retried within the same bound.
    async function seqQuery(method, argBytes, kind, untilPresent) {
        let got = decodeSeqLookup(await memphisQuery(method, argBytes), kind);
        for (const wait of SEQ_RETRY_WAITS_MS) {
            const behind = got.seq < maxSeq();
            const missing = untilPresent && got.value === null;
            if (!behind && !missing) break;
            await sleep(wait);
            got = decodeSeqLookup(await memphisQuery(method, argBytes), kind);
        }
        noteSeq(got.seq);
        got.stale = got.seq < maxSeq();
        return got;
    }

    // ─── CBOR (the minimum needed to extract authData) ─────────────────────
    function cborRead(buf, off) {
        const initial = buf[off++];
        const major = initial >> 5;
        const ai = initial & 0x1f;
        let val;
        if (ai < 24) val = ai;
        else if (ai === 24) { val = buf[off++]; }
        else if (ai === 25) { val = (buf[off++] << 8) | buf[off++]; }
        else if (ai === 26) {
            val = ((buf[off++] << 24) >>> 0) + (buf[off++] << 16) + (buf[off++] << 8) + buf[off++];
            val = val >>> 0;
        } else if (ai === 27) {
            // 8-byte length, rarely used at WebAuthn scale; reject for safety.
            throw new Error("CBOR 64-bit length unsupported");
        } else {
            throw new Error("CBOR indef/reserved unsupported ai=" + ai);
        }
        if (major === 0) return [val, off];
        if (major === 1) return [-1 - val, off];
        if (major === 2) return [buf.slice(off, off + val), off + val];
        if (major === 3) return [utf8d.decode(buf.slice(off, off + val)), off + val];
        if (major === 4) {
            const arr = [];
            for (let i = 0; i < val; i++) { const [v, o] = cborRead(buf, off); arr.push(v); off = o; }
            return [arr, off];
        }
        if (major === 5) {
            const map = new Map();
            for (let i = 0; i < val; i++) {
                const [k, o1] = cborRead(buf, off); off = o1;
                const [v, o2] = cborRead(buf, off); off = o2;
                map.set(typeof k === "string" ? k : k, v);
            }
            return [map, off];
        }
        if (major === 6) {
            // tagged value, read the inner item; we ignore tags.
            return cborRead(buf, off);
        }
        throw new Error("unsupported CBOR major: " + major);
    }

    // Given the raw CBOR-encoded attestation object, extract authData bytes.
    function extractAuthData(attestationObject) {
        const [obj] = cborRead(attestationObject, 0);
        if (!(obj instanceof Map)) throw new Error("attestation object is not a CBOR map");
        const authData = obj.get("authData");
        if (!(authData instanceof Uint8Array)) throw new Error("attestation missing authData bytes");
        return authData;
    }

    // Parse the authData layout and return { credentialId, credentialPublicKeyBytes }.
    // Layout:
    //   rpIdHash (32) | flags (1) | signCount (4) | aaguid (16) |
    //   credentialIdLength (2 BE) | credentialId (var) |
    //   credentialPublicKey (CBOR-encoded COSE_Key, var)
    function parseAttestedCredentialData(authData) {
        if (authData.length < 37 + 18) throw new Error("authData too short for attested credential data");
        const flags = authData[32];
        if ((flags & 0x40) === 0) throw new Error("authData flag AT (attested credential data) not set");
        let off = 37; // skip rpIdHash + flags + signCount
        off += 16;   // skip aaguid
        const credIdLen = (authData[off] << 8) | authData[off + 1];
        off += 2;
        const credentialId = authData.slice(off, off + credIdLen);
        off += credIdLen;
        // The COSE key is a single CBOR object starting at off; we need its
        // exact byte span so the canister can re-parse it.
        const start = off;
        const [_obj, end] = cborRead(authData, off);
        const credentialPublicKeyBytes = authData.slice(start, end);
        return { credentialId, credentialPublicKeyBytes };
    }

    // ─── WebAuthn ceremonies ───────────────────────────────────────────────
    //
    // Registration is a create()+get() PAIR over the same canister-issued
    // challenge, with attestation:"none":
    //   1. create() mints the credential; we extract only the COSE public key
    //      from authData (we do NOT use the attestation statement, "none"
    //      works on iOS/macOS Safari and Android, which don't emit "packed").
    //   2. get() immediately produces a real "webauthn.get" assertion over the
    //      same challenge, a standard ECDSA-P256 sig over
    //      authData ‖ SHA-256(clientDataJSON). The canister's INV-MEM-7
    //      verifier REQUIRES clientDataJSON.type == "webauthn.get" (see
    //      crates/memphis-webauthn verify_assertion), so the create-only
    //      ("webauthn.create") path is rejected.
    // Two user-presence prompts (one per ceremony); works on every device.
    async function webauthnCreate(challengeBytes, displayName) {
        // create()+get() PAIR over the same challenge. create() with
        // attestation:"none" mints the credential (we only need the COSE public
        // key from authData, no attStmt, so it works on iOS/macOS Safari and
        // Android which return "none"). An immediate get() yields a real
        // "webauthn.get" assertion, which the canister's INV-MEM-7 REQUIRES
        // (clientDataJSON.type must be "webauthn.get", see crates/memphis-webauthn
        // verify_assertion). Two user-presence prompts; works on every device.
        let created;
        try {
        created = await navigator.credentials.create({
            publicKey: {
                challenge: challengeBytes,
                rp: { id: RP_ID, name: "Memphis" },
                user: {
                    id: randomBytes(32),
                    name: displayName,
                    displayName: displayName,
                },
                pubKeyCredParams: await pubKeyCredParams(),
                // residentKey: without it the minted credential is non-
                // discoverable and signIn's get({allowCredentials: []}) cannot
                // find it. "required" plus the WebAuthn L1 spelling.
                authenticatorSelection: {
                    residentKey: "required",
                    requireResidentKey: true,
                    userVerification: "preferred",
                },
                timeout: 300000, // five minutes: a cross-device (QR) ceremony can take well over a minute
                attestation: "none",
            },
        });
        } catch (e) {
            if (e && e.name === "NotSupportedError") throw new Error(unsupportedAuthenticatorMessage(await supportedAlgorithms()));
            throw e;
        }
        if (!created) throw new Error("navigator.credentials.create returned null");
        const credentialId = new Uint8Array(created.rawId);
        const attestationObject = new Uint8Array(created.response.attestationObject);

        // Parse the CBOR attestationObject only to pull authData → COSE pubkey.
        const [obj] = cborRead(attestationObject, 0);
        if (!(obj instanceof Map)) throw new Error("attestationObject is not a CBOR map");
        const authData = obj.get("authData");
        if (!(authData instanceof Uint8Array)) {
            throw new Error("attestationObject missing authData");
        }
        const { credentialPublicKeyBytes } = parseAttestedCredentialData(authData);

        // Immediate get() over the SAME challenge → "webauthn.get" assertion.
        const assertion = await navigator.credentials.get({
            publicKey: {
                challenge: challengeBytes,
                rpId: RP_ID,
                allowCredentials: [
                    { type: "public-key", id: credentialId, transports: ["internal", "hybrid", "usb", "nfc", "ble"] },
                ],
                userVerification: "preferred",
                timeout: 300000, // five minutes: a cross-device (QR) ceremony can take well over a minute
            },
        });
        if (!assertion) throw new Error("navigator.credentials.get returned null (registration probe)");
        return {
            credentialId,
            cose_pub_key_bytes: credentialPublicKeyBytes,
            authenticator_data: new Uint8Array(assertion.response.authenticatorData),
            client_data_json: new Uint8Array(assertion.response.clientDataJSON),
            signature: new Uint8Array(assertion.response.signature),
        };
    }

    // A NotAllowedError carries no detail by design (the browser hides why); the
    // cases that produce it here are a cancelled or timed-out prompt, a phone
    // reached through a QR code that could not connect over Bluetooth, or a
    // device holding no passkey for this origin. Say so, and keep the name.
    function legibleGetError(e) {
        if (!e || e.name !== "NotAllowedError") return e;
        const err = new Error(
            "The passkey sign-in did not complete (NotAllowedError). Either the prompt was cancelled or timed out, " +
            "the device holds no passkey for " + RP_ID + ", or, when signing in through a QR code from another device, " +
            "the two devices could not connect: both need Bluetooth on and the phone prompt must be completed. " +
            "Try again on the device that registered the passkey, or register this device as a second factor.");
        err.name = "NotAllowedError";
        err.cause = e;
        return err;
    }

    async function webauthnGet(challengeBytes, allowCredentialIds) {
        let cred;
        try {
        cred = await navigator.credentials.get({
            publicKey: {
                challenge: challengeBytes,
                rpId: RP_ID,
                allowCredentials: (allowCredentialIds || []).map(id => ({
                    type: "public-key",
                    id,
                    transports: ["internal", "hybrid", "usb", "nfc", "ble"],
                })),
                userVerification: "preferred",
                timeout: 300000, // five minutes: a cross-device (QR) ceremony can take well over a minute
            },
        });
        } catch (e) { throw legibleGetError(e); }
        if (!cred) throw new Error("navigator.credentials.get returned null");
        return {
            credentialId: new Uint8Array(cred.rawId),
            authenticatorData: new Uint8Array(cred.response.authenticatorData),
            clientDataJSON: new Uint8Array(cred.response.clientDataJSON),
            signature: new Uint8Array(cred.response.signature),
        };
    }

    // ─── a passkey Memphis does not hold ───────────────────────────────────
    //
    // A device keeps every passkey ever saved for this site, including one
    // saved during a sign-up that never finished (the ceremony saves passkey 1
    // before it asks for passkey 2, and registers only at the end). Sign-in
    // asks with allowCredentials = [], so such a passkey is offered next to the
    // real one, or alone, and `authenticate` could only answer FactorNotFound.
    //
    // So the passkey the device chose is looked up before it is used:
    //   - Memphis holds it for this anchor  -> sign in as before;
    //   - it holds it for another anchor    -> say so, nothing is written;
    //   - it does not hold it               -> say so in plain words, and how
    //     to delete it from the device; nothing is written.
    //
    // The page never asks the password manager to drop a passkey itself
    // (WebAuthn L3 signalUnknownCredential). Chrome deletes the passkey at once
    // and shows "This passkey was deleted from this site", and the page cannot
    // be sure the passkey opens nothing: a registration answered with an error
    // by one node may still have run on the chain. A passkey left on the
    // device costs the person one extra entry in the list; a deleted one can
    // cost them their identity's only passkey (27 October 2026).

    /** Always false: the page does not drop passkeys (see above). Kept so the
     *  callers and the plain-words messages need no second branch. */
    async function signalUnknownCredential(_credentialId) {
        return false;
    }

    /** Passkeys minted during a sign-up attempt that registered nothing are
     *  left on the device (see above). Returns how many were dropped: 0. */
    async function forgetUnregisteredPasskeys(credentialIds) {
        let n = 0;
        for (const id of credentialIds || []) if (id && await signalUnknownCredential(id)) n++;
        return n;
    }

    function pendingCredential(hex) {
        const r = loadPendingRegistration(null);
        return !!(r && (r.credentials || []).includes(hex));
    }

    function unknownPasskeyError(name, signalled, credentialIdHex) {
        const removed = signalled
            ? " It has been removed from your passkey list."
            : " You can delete it from your device's passkey list (in Chrome: passwords.google.com).";
        const next = name
            ? " Press Continue again and choose your other passkey for " + name + ", or create your identity again."
            : " Choose another passkey, or create your identity again.";
        return typedError("MemphisPasskeyNotRegistered",
            "This passkey was saved during a sign-up that did not finish, so Memphis does not know it." + removed + next,
            { credentialIdHex, signalled });
    }

    /**
     * Before `authenticate`: is the passkey the device chose one Memphis holds,
     * and (for a handle sign-in) for this identity? Throws a plain-words typed
     * error when not. A Memphis without anchor_for_credential is not asked.
     */
    async function checkPresentedPasskey(credentialId, anchorBytes, name) {
        if (!(await hasCapability("anchor_for_credential"))) return;
        const got = await seqQuery("anchor_for_credential", encBlob(credentialId), "blob", true);
        const hex = bytesToHex(credentialId);
        if (got.value) {
            if (anchorBytes && bytesToHex(got.value) !== bytesToHex(anchorBytes)) {
                throw typedError("MemphisPasskeyOtherIdentity",
                    "This passkey belongs to a different identity, not " + name + ". Press Continue again and choose the passkey you made for " + name + ".",
                    { credentialIdHex: hex });
            }
            return;
        }
        const signalled = pendingCredential(hex) ? false : await signalUnknownCredential(credentialId);
        throw unknownPasskeyError(name, signalled, hex);
    }

    /** `authenticate` refused: FactorNotFound is the chain's own word that it
     *  does not hold this passkey, said in plain words; anything else as is. */
    async function authenticateRefusal(err, credentialId, name) {
        if (err.name === "FactorNotFound") {
            const hex = bytesToHex(credentialId);
            const signalled = pendingCredential(hex) ? false : await signalUnknownCredential(credentialId);
            return unknownPasskeyError(name, signalled, hex);
        }
        return new Error("authenticate: " + err.name);
    }

    // ─── High-level flows ──────────────────────────────────────────────────
    function validateName(name) {
        const n = name.trim().toLowerCase();
        if (!n.endsWith(".thebes")) throw new Error("name must end with .thebes");
        const stem = n.slice(0, -".thebes".length);
        if (stem.length < 3 || stem.length > 32) throw new Error("name stem must be 3-32 chars");
        if (!/^[a-z0-9-]+$/.test(stem)) throw new Error("name stem may only contain a-z 0-9 -");
        if (stem.startsWith("-") || stem.endsWith("-")) throw new Error("stem may not start/end with -");
        return n;
    }

    async function lookupAnchor(name, untilPresent) {
        if (await hasCapability("anchor_for_name_v2")) {
            return (await seqQuery("anchor_for_name_v2", encText(name), "blob", !!untilPresent)).value;
        }
        const reply = await memphisQuery("anchor_for_name", encText(name));
        return decodeOptBlob(reply);
    }

    async function lookupNameToPrincipal(name) {
        const reply = await memphisQuery("lookup_name", encText(name));
        return decodeOptBlob(reply);
    }

    async function nameForPrincipal(principalBytes) {
        const reply = await memphisQuery("name_for", encBlob(principalBytes));
        // (opt text) reply
        let off = expectDidlMagic(reply);
        off = skipTypeTable(reply, off);
        const present = reply[off++];
        if (present === 0) return null;
        const [len, a1] = readUleb(reply, off); off = a1;
        return utf8d.decode(reply.slice(off, off + Number(len)));
    }

    async function register(name) {
        const validated = validateName(name);
        // 1. begin_registration -> 32-byte challenge
        const challengeReply = await memphisCallAwait("begin_registration", new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0x00, 0x00]));
        const dec = decodeResultBlob(challengeReply);
        if (dec.err) throw new Error("begin_registration: " + dec.err.name);
        const challenge = dec.ok;

        // 2. Pair of WebAuthn ceremonies (create + immediate get over same challenge)
        const factor = await webauthnCreate(challenge, validated);

        // 3. register([factor]) then claim_name, resumable between the two.
        return await submitRegistration(validated, encVecFactorRegistration([
            {
                credential_id: factor.credentialId,
                cose_pub_key_bytes: factor.cose_pub_key_bytes,
                authenticator_data: factor.authenticator_data,
                client_data_json: factor.client_data_json,
                signature: factor.signature,
            },
        ]), [bytesToHex(factor.credentialId)]);
    }

    // ─── registration, resumable ───────────────────────────────────────────
    //
    // An identity is two writes: `register` mints the anchor and a session,
    // `claim_name` binds the handle. A client that gives up between them
    // leaves an anchor that no handle will ever find, with the person's
    // passkeys bound to it, and a retry mints a second one. So what the
    // client knows is written down at each step, on this origin:
    //
    //   stage "submitted"  : `register` is on the wire (its hash is in the
    //                        pending-call slot); the reply may still arrive
    //   stage "registered" : `register` answered; the session token and the
    //                        anchor are held; `claim_name` has not confirmed
    //
    // `resumePendingRegistration(name)` finishes from either stage without a
    // new passkey prompt and without a second anchor. `claim_name` is
    // idempotent on the canister (the same identity claiming the same name
    // again is Ok), so retrying it is always safe.
    //
    // Resume is explicit, by the same handle, and BEFORE a page generates a
    // new recovery phrase: the anchor being resumed holds the phrase from the
    // earlier attempt, and a page that showed a fresh phrase and then resumed
    // would leave the person holding words that open nothing. A fresh
    // registration under a name that has a pending record supersedes it.
    const PENDING_REG_KEY = "memphisPendingRegistrationV1";

    function savePendingRegistration(rec) {
        try { localStorage.setItem(PENDING_REG_KEY, JSON.stringify(Object.assign({ at: Date.now() }, rec))); } catch (_) {}
    }
    function loadPendingRegistration(name) {
        try {
            const raw = localStorage.getItem(PENDING_REG_KEY);
            if (!raw) return null;
            const r = JSON.parse(raw);
            if (!r || !r.name || !r.stage) return null;
            if (name && r.name !== name) return null;
            // A held session is good for the canister's session life; past a
            // day nothing here can still be claimed.
            if (!r.at || Date.now() - r.at > 24 * 60 * 60 * 1000) { clearPendingRegistration(); return null; }
            return r;
        } catch (_) { return null; }
    }
    function clearPendingRegistration() { try { localStorage.removeItem(PENDING_REG_KEY); } catch (_) {} }
    /** The registration this browser has not finished, if any: { name, stage, at }. */
    function pendingRegistration() {
        const r = loadPendingRegistration(null);
        return r ? { name: r.name, stage: r.stage, at: r.at } : null;
    }

    function sessionFromRegistration(validated, ok) {
        return {
            name: validated,
            anchor_id_hex: bytesToHex(ok.anchor_id),
            session_token_hex: bytesToHex(ok.session_token),
            expires_at_ns: ok.expires_at_ns.toString(),
            // Display tag = last 4 hex chars of anchor_id_hex. The canister
            // returns the canonical value; an older canister without the
            // field gets the same formula applied client-side.
            display_tag: ok.display_tag || bytesToHex(ok.anchor_id).slice(-4),
        };
    }

    // The registration write, from "on the wire" to "signed in".
    async function submitRegistration(validated, regArgBytes, credentialIdsHex) {
        clearPendingCall();
        savePendingRegistration({ name: validated, stage: "submitted", credentials: credentialIdsHex || [] });
        const v2 = await hasCapability("register_v2");
        let regReply;
        try {
            regReply = await memphisCallAwait(v2 ? "register_v2" : "register", regArgBytes);
        } catch (e) {
            // Refused outright: nothing was minted, nothing to resume.
            if (e && (e.code === "MemphisCanisterError" || e.code === "MemphisNetworkBusy")) clearPendingRegistration();
            // The canister ran it and refused: no anchor holds these passkeys,
            // so a page may ask the password manager to drop them.
            if (e && e.code === "MemphisCanisterError") e.registrationRefused = true;
            // Ran, reply lost: the anchor exists and holds these credentials.
            // With a canister that answers anchor_for_credential the identity
            // is recovered here with one passkey prompt; without one the
            // record stays for a later attempt to try again.
            if (e && e.code === "MemphisSubmittedButLost" && (credentialIdsHex || []).length) {
                const recovered = await recoverRegistration(validated, credentialIdsHex);
                if (recovered) return recovered;
            }
            throw e;
        }
        return await finishRegistration(validated, regReply, v2);
    }

    /**
     * The identity exists on the chain and this browser holds its passkeys,
     * but the registration reply never arrived. From a credential id alone:
     * the anchor (anchor_for_credential), a bound challenge, one assertion by
     * that passkey, a session, and the handle bound to it. Returns the session,
     * or null when the canister cannot answer anchor_for_credential.
     */
    async function recoverRegistration(validated, credentialIdsHex) {
        if (!(await hasCapability("anchor_for_credential"))) return null;
        emitProgress("Recovering the identity that was created for you.");
        let anchorBytes = null, credId = null;
        for (const hex of credentialIdsHex) {
            const got = await seqQuery("anchor_for_credential", encBlob(hexToBytes(hex)), "blob", true);
            if (got.value) { anchorBytes = got.value; credId = hexToBytes(hex); break; }
        }
        if (!anchorBytes) return null;
        const challengeReply = await memphisCallAwait("begin_authentication", encBlob(anchorBytes));
        const dec = decodeResultBlob(challengeReply);
        if (dec.err) throw new Error("begin_authentication: " + (dec.err.message || dec.err.name));
        const assertion = await webauthnGet(dec.ok, [credId]);
        const authReply = await memphisCallAwait("authenticate", encFactorAssertion({
            credential_id: assertion.credentialId,
            authenticator_data: assertion.authenticatorData,
            client_data_json: assertion.clientDataJSON,
            signature: assertion.signature,
        }));
        const authDec = decodeResultRecordAuth(authReply);
        if (authDec.err) throw new Error("authenticate: " + authDec.err.name);
        const session = {
            name: validated,
            anchor_id_hex: bytesToHex(anchorBytes),
            session_token_hex: bytesToHex(authDec.ok.session_token),
            expires_at_ns: authDec.ok.expires_at_ns.toString(),
            display_tag: bytesToHex(anchorBytes).slice(-4),
        };
        savePendingRegistration({ name: validated, stage: "registered", session });
        return await claimForSession(validated, session);
    }

    async function finishRegistration(validated, regReply, v2) {
        const regDec = v2
            ? decodeResultRecordFields(regReply, [
                ["anchor_id", "blob"], ["session_token", "blob"], ["expires_at_ns", "nat64"],
                ["display_tag", "text"], ["seq", "nat64"]])
            : decodeResultRecordReg(regReply);
        if (regDec.ok && regDec.ok.seq !== undefined) noteSeq(regDec.ok.seq);
        if (regDec.err) {
            clearPendingRegistration();
            // Carry the typed variant + the canister's sentence so callers can
            // react (e.g. INV-MEM-1 -> run the multi-factor signup ceremony).
            const e = new Error("register: " + (regDec.err.message || regDec.err.name));
            e.code = regDec.err.name;
            e.errId = regDec.err.id;
            e.detail = regDec.err.message;
            e.registrationRefused = true;
            throw e;
        }
        const session = sessionFromRegistration(validated, regDec.ok);
        savePendingRegistration({ name: validated, stage: "registered", session });
        return await claimForSession(validated, session);
    }

    async function claimForSession(validated, session) {
        emitProgress("Binding your handle to the new identity.");
        const v2 = await hasCapability("claim_name_v2");
        const claimReply = await memphisCallAwait(
            v2 ? "claim_name_v2" : "claim_name",
            encClaimNameArgs(hexToBytes(session.session_token_hex), validated, location.origin, 0)
        );
        const claimDec = v2
            ? decodeResultRecordFields(claimReply, [["name", "text"], ["seq", "nat64"]])
            : decodeResultText(claimReply);
        if (claimDec.ok && claimDec.ok.seq !== undefined) noteSeq(claimDec.ok.seq);
        if (claimDec.err) {
            const detail = claimDec.err.message || claimDec.err.name;
            // The canister refused the claim: either the name went to someone
            // else meanwhile, or the held session is no longer valid. In both
            // cases this record cannot complete; a fresh registration can.
            clearPendingRegistration();
            const e = new Error("claim_name: " + detail);
            e.code = /already taken/i.test(detail) ? "MemphisNameTaken" : claimDec.err.name;
            e.detail = detail;
            throw e;
        }
        clearPendingRegistration();
        saveSession(session);
        return session;
    }

    /**
     * Finish a registration this browser started and did not confirm, for
     * `name`. Returns the session when it could be finished, null when there
     * is nothing pending for that handle (or what was pending can no longer
     * execute), and throws when the network is still not answering, in which
     * case the record is kept and a later call resumes again.
     */
    async function resumePendingRegistration(name) {
        const validated = validateName(name);
        const rec = loadPendingRegistration(validated);
        if (!rec) return null;
        if (rec.stage === "registered" && rec.session && rec.session.session_token_hex) {
            emitProgress("Finishing the identity you started.");
            return await claimForSession(validated, rec.session);
        }
        if (rec.stage === "submitted") {
            const method = (await hasCapability("register_v2")) ? "register_v2" : "register";
            const reply = await collectPendingCall(method, 30000);
            if (reply) {
                emitProgress("Finishing the identity you started.");
                return await finishRegistration(validated, reply, method === "register_v2");
            }
            // No reply to collect. If the write ran anyway, the credentials
            // this browser minted lead back to the anchor.
            if (rec.credentials && rec.credentials.length) {
                const recovered = await recoverRegistration(validated, rec.credentials);
                if (recovered) return recovered;
            }
            // Not executed within the wait, or dead: the record stays only
            // while the hash is still alive in the pool.
            if (!loadPendingCall(method)) clearPendingRegistration();
            return null;
        }
        clearPendingRegistration();
        return null;
    }

    // The name lookup, with the reads this browser has earned. A query goes
    // to whichever node the boundary picks, and a node that has not executed
    // a write yet answers as if it never happened. When THIS browser
    // registered the handle, it knows better than one node's answer: the
    // lookup is retried for a bounded while, and the anchor the registration
    // returned is used if the query still misses (the canister refuses an
    // anchor that does not exist, so nothing is trusted that it does not hold).
    async function anchorForOwnName(validated) {
        const held = loadSession();
        const own = held && held.name === validated && held.anchor_id_hex ? held : null;
        let anchorBytes = await lookupAnchor(validated, !!own);
        if (anchorBytes) return anchorBytes;
        if (!own) return null;
        for (const wait of [500, 1000, 2000, 4000]) {
            await sleep(wait);
            anchorBytes = await lookupAnchor(validated);
            if (anchorBytes) return anchorBytes;
        }
        return hexToBytes(own.anchor_id_hex);
    }

    async function signIn(name) {
        const validated = validateName(name);
        let anchorBytes = await anchorForOwnName(validated);
        if (!anchorBytes) {
            // A registration this browser did not finish is finished now,
            // instead of telling the person they do not exist.
            const resumed = await resumePendingRegistration(validated);
            if (resumed) return resumed;
            throw typedError("NameNotRegistered", "no Memphis identity for " + validated + ", register first", { nameRequested: validated });
        }
        // 1. begin_authentication(anchor_id)
        const challengeReply = await memphisCallAwait("begin_authentication", encBlob(anchorBytes));
        const dec = decodeResultBlob(challengeReply);
        if (dec.err) throw new Error("begin_authentication: " + dec.err.name);
        const challenge = dec.ok;
        // 2. navigator.credentials.get, offering only this anchor's passkeys
        //    when Memphis can list them (credentials_for_anchor), so a passkey
        //    from an unfinished sign-up or another identity is never offered.
        //    Otherwise allowCredentials = [] and the device offers every
        //    passkey it holds for the rp; the check below then catches a
        //    wrong one before `authenticate`.
        const allow = await credentialsForAnchor(anchorBytes);
        let assertion;
        try {
            assertion = await webauthnGet(challenge, allow);
        } catch (e) {
            // Offered only this identity's passkeys, a device that holds none
            // of them has nothing to show, and the browser says only
            // NotAllowedError (as it does for a cancelled prompt). Say what it
            // means here, and what else opens the identity.
            if (allow.length && e && e.name === "NotAllowedError") {
                throw typedError("MemphisNoPasskeyHere",
                    "This device has no passkey for " + validated + ", or the passkey prompt was cancelled. Sign in on the device where you made " +
                    validated + ", or use \u201cSign in with your phone\u201d or \u201cSign in with your recovery phrase\u201d.",
                    { nameRequested: validated, cause: e });
            }
            throw e;
        }
        // 3. the passkey the device chose is one Memphis holds for this anchor
        await checkPresentedPasskey(assertion.credentialId, anchorBytes, validated);
        // 4. authenticate
        emitProgress("The network is confirming your sign-in.");
        const authReply = await memphisCallAwait("authenticate", encFactorAssertion({
            credential_id: assertion.credentialId,
            authenticator_data: assertion.authenticatorData,
            client_data_json: assertion.clientDataJSON,
            signature: assertion.signature,
        }));
        const authDec = decodeResultRecordAuth(authReply);
        if (authDec.err) throw await authenticateRefusal(authDec.err, assertion.credentialId, validated);
        const session = {
            name: validated,
            anchor_id_hex: bytesToHex(anchorBytes),
            session_token_hex: bytesToHex(authDec.ok.session_token),
            expires_at_ns: authDec.ok.expires_at_ns.toString(),
            // AuthResult doesn't carry display_tag (the reply is just token +
            // expiry); derive it client-side from anchor_id. The canister
            // uses the same formula in its display_tag().
            display_tag: bytesToHex(anchorBytes).slice(-4),
        };
        saveSession(session);
        return session;
    }

    // Never silently mint a NEW anchor under a name the user expected to sign
    // INTO. If the name resolves, sign in. If it does not, the caller must
    // explicitly opt into creation (`{ confirmCreate: true }`) after asking the
    // user; otherwise a typed `NameNotRegistered` is thrown so the UI can
    // confirm. A lookup miss must never re-register. A registration this
    // browser started and did not confirm is finished first: to the person it
    // is the identity they just created, and it must not read as absent.
    async function signInOrRegister(name, opts) {
        const validated = validateName(name);
        const anchorBytes = await anchorForOwnName(validated);
        if (anchorBytes) return signIn(validated);
        const resumed = await resumePendingRegistration(validated);
        if (resumed) return resumed;
        if (opts && opts.confirmCreate === true) return register(validated);
        const err = new Error("No Memphis identity exists for \"" + validated + "\".");
        err.code = "NameNotRegistered";
        err.nameRequested = validated;
        throw err;
    }

    /**
     * Sign in with the passkey on this device, no handle typed. The canister
     * mints an authentication challenge bound to no anchor, the authenticator
     * chooses the credential, and the assertion binds the challenge to that
     * credential's anchor. The handle comes back from the anchor (null when
     * the identity never claimed one). Needs a canister that lists
     * `discoverable_authentication`; throws `MemphisNotSupported` otherwise.
     */
    async function signInDiscoverable() {
        if (!(await hasCapability("discoverable_authentication"))) {
            throw typedError("MemphisNotSupported", "This Memphis does not offer sign-in without a handle yet.");
        }
        const challengeReply = await memphisCallAwait("begin_authentication_discoverable", new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0x00, 0x00]));
        const dec = decodeResultBlob(challengeReply);
        if (dec.err) throw new Error("begin_authentication_discoverable: " + (dec.err.message || dec.err.name));
        const assertion = await webauthnGet(dec.ok, []);
        await checkPresentedPasskey(assertion.credentialId, null, null);
        emitProgress("The network is confirming your sign-in.");
        const authReply = await memphisCallAwait("authenticate", encFactorAssertion({
            credential_id: assertion.credentialId,
            authenticator_data: assertion.authenticatorData,
            client_data_json: assertion.clientDataJSON,
            signature: assertion.signature,
        }));
        const authDec = decodeResultRecordAuth(authReply);
        if (authDec.err) throw await authenticateRefusal(authDec.err, assertion.credentialId, null);
        // The anchor and the handle are old writes: no staleness to guard.
        const anchor = await seqQuery("anchor_for_credential", encBlob(assertion.credentialId), "blob", true);
        if (!anchor.value) throw new Error("anchor_for_credential: the credential that just signed in is unknown");
        const named = await seqQuery("name_for_anchor", encBlob(anchor.value), "text", false);
        const session = {
            name: named.value || null,
            anchor_id_hex: bytesToHex(anchor.value),
            session_token_hex: bytesToHex(authDec.ok.session_token),
            expires_at_ns: authDec.ok.expires_at_ns.toString(),
            display_tag: bytesToHex(anchor.value).slice(-4),
        };
        saveSession(session);
        return session;
    }

    // ─── P2, factor lifecycle: add device / recovery phrase / remove ──────
    //
    // Canister surface:
    //   begin_add_factor(session_token)                       -> challenge
    //   add_factor(session_token, FactorRegistration, kind)   -> AddFactorResult
    //   remove_factor(session_token, factor_id)               -> RemoveFactorStatus
    //   cancel_factor_removal(session_token, factor_id)       -> ()
    //   list_factors(session_token)                           -> vec FactorInfo
    // A RecoveryPhrase factor is a client-side BIP39-derived P-256 key
    // (recovery.js / global.MemphisRecovery); its assertions are synthetic but
    // byte-shape-identical to a platform authenticator's, so the canister's
    // INV-MEM-7 path verifies both the same way.

    const TY_NULL = -1;
    const TY_VARIANT = -21;
    const FACTOR_KIND_VARIANTS = ["WebAuthn", "RecoveryPhrase"];

    function factorKindWireIndex(kindName) {
        const order = FACTOR_KIND_VARIANTS
            .map(n => ({ name: n, hash: candidFieldHash(n) }))
            .sort((a, b) => a.hash - b.hash);
        const idx = order.findIndex(e => e.name === kindName);
        if (idx < 0) throw new Error("unknown factor kind " + kindName);
        return { idx, order };
    }

    // Encode `(blob, FactorRegistration, FactorKindArg)` for add_factor.
    function encAddFactorArgs(tokenBytes, factor, kindName) {
        const sorted = FACTOR_REG_FIELDS
            .map(([n, t]) => ({ name: n, hash: candidFieldHash(n), t }))
            .sort((a, b) => a.hash - b.hash);
        const kind = factorKindWireIndex(kindName);
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(3));
        // T0 = vec nat8 (blob)
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        // T1 = record { fields -> T0 }
        out.push(...sleb(TY.RECORD));
        out.push(...uleb(sorted.length));
        for (const f of sorted) {
            out.push(...uleb(f.hash));
            out.push(...sleb(0));
        }
        // T2 = variant { kinds -> null }, fields in hash order
        out.push(...sleb(TY_VARIANT));
        out.push(...uleb(kind.order.length));
        for (const e of kind.order) {
            out.push(...uleb(e.hash));
            out.push(...sleb(TY_NULL));
        }
        // 3 args: T0, T1, T2
        out.push(...uleb(3));
        out.push(...sleb(0));
        out.push(...sleb(1));
        out.push(...sleb(2));
        // value: blob token
        out.push(...uleb(tokenBytes.length));
        for (const b of tokenBytes) out.push(b);
        // value: record
        for (const fd of sorted) {
            const v = factor[fd.name];
            if (!(v instanceof Uint8Array)) throw new Error("factor field " + fd.name + " must be Uint8Array");
            out.push(...uleb(v.length));
            for (const b of v) out.push(b);
        }
        // value: variant index (null payload -> nothing)
        out.push(...uleb(kind.idx));
        return new Uint8Array(out);
    }

    // Encode `(blob, blob)` for remove_factor / cancel_factor_removal.
    function encTwoBlobs(aBytes, bBytes) {
        const out = [];
        out.push(0x44, 0x49, 0x44, 0x4c);
        out.push(...uleb(1));
        out.push(...sleb(TY.VEC));
        out.push(...sleb(TY.BLOB_BYTES));
        out.push(...uleb(2));
        out.push(...sleb(0));
        out.push(...sleb(0));
        for (const bytes of [aBytes, bBytes]) {
            out.push(...uleb(bytes.length));
            for (const b of bytes) out.push(b);
        }
        return new Uint8Array(out);
    }

    // Decode `variant { Ok : AddFactorResult; Err }`.
    function decodeResultAddFactor(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag !== 0n) return { err: extractErrorTag(replyBytes, off, tag) };
        const rec = {};
        for (const fd of sortedFieldOrder([["factor_id", "blob"], ["factor_count", "nat64"]])) {
            if (fd.t === "blob") {
                const [len, ax] = readUleb(replyBytes, off); off = ax;
                rec[fd.name] = replyBytes.slice(off, off + Number(len));
                off += Number(len);
            } else {
                let v = 0n;
                for (let i = 0n; i < 8n; i++) v |= BigInt(replyBytes[off + Number(i)]) << (i * 8n);
                rec[fd.name] = v;
                off += 8;
            }
        }
        return { ok: rec };
    }

    // Decode `variant { Ok : RemoveFactorStatus; Err }` where
    // RemoveFactorStatus = variant { PendingUntil : record { effective_at_ns };
    // Removed } (fields hash-sorted on the wire).
    function decodeResultRemoveFactor(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag !== 0n) return { err: extractErrorTag(replyBytes, off, tag) };
        const order = ["PendingUntil", "Removed"]
            .map(n => ({ name: n, hash: candidFieldHash(n) }))
            .sort((a, b) => a.hash - b.hash);
        const [itag, a2] = readUleb(replyBytes, off); off = a2;
        const which = order[Number(itag)] ? order[Number(itag)].name : null;
        if (which === "Removed") return { ok: { status: "Removed" } };
        if (which === "PendingUntil") {
            let v = 0n;
            for (let i = 0n; i < 8n; i++) v |= BigInt(replyBytes[off + Number(i)]) << (i * 8n);
            return { ok: { status: "PendingUntil", effective_at_ns: v } };
        }
        return { err: { tag: Number(itag), name: "unknown-remove-status" } };
    }

    // Decode `variant { Ok : vec FactorInfo; Err }` where FactorInfo =
    // record { factor_id : blob; kind : FactorKindArg; removal_effective_at_ns : opt nat64 }.
    function decodeResultFactorInfos(replyBytes) {
        let off = expectDidlMagic(replyBytes);
        off = skipTypeTable(replyBytes, off);
        const [tag, a1] = readUleb(replyBytes, off); off = a1;
        if (tag !== 0n) return { err: extractErrorTag(replyBytes, off, tag) };
        const kindOrder = FACTOR_KIND_VARIANTS
            .map(n => ({ name: n, hash: candidFieldHash(n) }))
            .sort((a, b) => a.hash - b.hash);
        const fieldOrder = sortedFieldOrder([
            ["factor_id", "blob"],
            ["kind", "kind"],
            ["removal_effective_at_ns", "optnat64"],
        ]);
        const [count, a2] = readUleb(replyBytes, off); off = a2;
        const rows = [];
        for (let i = 0n; i < count; i++) {
            const row = {};
            for (const fd of fieldOrder) {
                if (fd.t === "blob") {
                    const [len, ax] = readUleb(replyBytes, off); off = ax;
                    row[fd.name] = replyBytes.slice(off, off + Number(len));
                    off += Number(len);
                } else if (fd.t === "kind") {
                    const [ktag, ax] = readUleb(replyBytes, off); off = ax;
                    row[fd.name] = kindOrder[Number(ktag)] ? kindOrder[Number(ktag)].name : ("kind#" + ktag);
                } else { // opt nat64
                    const present = replyBytes[off++];
                    if (present === 0) { row[fd.name] = null; continue; }
                    let v = 0n;
                    for (let j = 0n; j < 8n; j++) v |= BigInt(replyBytes[off + Number(j)]) << (j * 8n);
                    row[fd.name] = v;
                    off += 8;
                }
            }
            rows.push(row);
        }
        return { ok: rows };
    }

    // ── synthetic (recovery-phrase) assertion envelope ─────────────────────
    async function sha256b(bytes) {
        return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    }
    function bytesToBase64Url(u8) {
        let bin = "";
        for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
        return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    // Build the WebAuthn-shaped blobs a platform authenticator would produce,
    // signed by the phrase-derived key instead: authenticatorData =
    // rpIdHash ‖ flags(UP|UV) ‖ signCount(0); clientDataJSON carries the
    // challenge (base64url) and THIS page's origin; the ECDSA message is
    // authData ‖ SHA-256(clientDataJSON), exactly what INV-MEM-7 verifies.
    async function buildRecoveryAssertion(identity, challengeBytes) {
        const rpIdHash = await sha256b(utf8.encode(RP_ID));
        const authData = concat(rpIdHash, new Uint8Array([0x05]), new Uint8Array(4));
        const cdj = utf8.encode(JSON.stringify({
            type: "webauthn.get",
            challenge: bytesToBase64Url(challengeBytes),
            origin: location.origin,
        }));
        const cdjHash = await sha256b(cdj);
        const signature = await identity.sign(concat(authData, cdjHash));
        return { authenticator_data: authData, client_data_json: cdj, signature };
    }

    function requireRecoveryModule() {
        if (!global.MemphisRecovery) {
            throw new Error("recovery.js not loaded (window.MemphisRecovery missing)");
        }
        return global.MemphisRecovery;
    }

    // ── high-level factor flows ────────────────────────────────────────────

    async function beginAddFactor(sessionTokenHex) {
        const reply = await memphisCallAwait("begin_add_factor", encBlob(hexToBytes(sessionTokenHex)));
        const dec = decodeResultBlob(reply);
        if (dec.err) throw new Error("begin_add_factor: " + (dec.err.message || dec.err.name));
        return dec.ok;
    }

    async function submitAddFactor(sessionTokenHex, factorReg, kindName) {
        const reply = await memphisCallAwait(
            "add_factor",
            encAddFactorArgs(hexToBytes(sessionTokenHex), factorReg, kindName)
        );
        const dec = decodeResultAddFactor(reply);
        if (dec.err) throw new Error("add_factor: " + (dec.err.message || dec.err.name));
        return {
            factor_id_hex: bytesToHex(dec.ok.factor_id),
            factor_count: Number(dec.ok.factor_count),
        };
    }

    /// Attach a NEW device passkey to the signed-in identity. Two prompts
    /// (create + assertion probe), same shape as registration.
    async function addDevice(sessionTokenHex, label) {
        const challenge = await beginAddFactor(sessionTokenHex);
        const f = await webauthnCreate(challenge, label || "memphis device");
        return submitAddFactor(sessionTokenHex, {
            credential_id: f.credentialId,
            cose_pub_key_bytes: f.cose_pub_key_bytes,
            authenticator_data: f.authenticator_data,
            client_data_json: f.client_data_json,
            signature: f.signature,
        }, "WebAuthn");
    }

    /// Generate a recovery phrase, register its derived key as a
    /// RecoveryPhrase factor, and hand the phrase back for one-time display.
    /// The phrase itself never leaves the browser.
    async function setupRecoveryPhrase(sessionTokenHex) {
        const R = requireRecoveryModule();
        const phrase = await R.generatePhrase();
        const identity = await R.deriveIdentity(phrase);
        const challenge = await beginAddFactor(sessionTokenHex);
        const blobs = await buildRecoveryAssertion(identity, challenge);
        const added = await submitAddFactor(sessionTokenHex, {
            credential_id: identity.credentialId,
            cose_pub_key_bytes: identity.cosePubKey,
            authenticator_data: blobs.authenticator_data,
            client_data_json: blobs.client_data_json,
            signature: blobs.signature,
        }, "RecoveryPhrase");
        return { phrase, factor_id_hex: added.factor_id_hex, factor_count: added.factor_count };
    }

    /// Zero-device sign-in: name + recovery phrase, no authenticator involved.
    async function signInWithRecoveryPhrase(name, phrase) {
        const R = requireRecoveryModule();
        const validated = validateName(name);
        if (!(await R.validatePhrase(phrase))) {
            throw typedError("MemphisPhraseInvalid", "Those are not twelve recovery-phrase words in a valid order. Check each word and its spelling.");
        }
        const anchorBytes = await lookupAnchor(validated);
        if (!anchorBytes) throw typedError("NameNotRegistered", "There is no Memphis identity called " + validated + ". Check the handle.", { nameRequested: validated });
        const identity = await R.deriveIdentity(phrase);
        // The phrase names its own identity: one Memphis does not hold, or holds
        // for someone else, is said in plain words before anything is written.
        if (await hasCapability("anchor_for_credential")) {
            const owner = (await seqQuery("anchor_for_credential", encBlob(identity.credentialId), "blob", true)).value;
            if (!owner) {
                throw typedError("MemphisPhraseNotRegistered",
                    "These words are not the recovery phrase of " + validated + ". Check each word and its order; the phrase is the one shown when the identity was created.");
            }
            if (bytesToHex(owner) !== bytesToHex(anchorBytes)) {
                throw typedError("MemphisPhraseOtherIdentity",
                    "This recovery phrase belongs to a different identity, not " + validated + ". Check the handle.");
            }
        }
        const challengeReply = await memphisCallAwait("begin_authentication", encBlob(anchorBytes));
        const dec = decodeResultBlob(challengeReply);
        if (dec.err) throw new Error("begin_authentication: " + (dec.err.message || dec.err.name));
        const blobs = await buildRecoveryAssertion(identity, dec.ok);
        const authReply = await memphisCallAwait("authenticate", encFactorAssertion({
            credential_id: identity.credentialId,
            authenticator_data: blobs.authenticator_data,
            client_data_json: blobs.client_data_json,
            signature: blobs.signature,
        }));
        const authDec = decodeResultRecordAuth(authReply);
        if (authDec.err) {
            const n = authDec.err.name;
            throw n === "FactorNotFound"
                ? typedError("MemphisPhraseNotRegistered", "These words are not the recovery phrase of " + validated + ". Check each word and its order.")
                : new Error("authenticate: " + (authDec.err.message || n));
        }
        const session = {
            name: validated,
            anchor_id_hex: bytesToHex(anchorBytes),
            session_token_hex: bytesToHex(authDec.ok.session_token),
            expires_at_ns: authDec.ok.expires_at_ns.toString(),
            display_tag: bytesToHex(anchorBytes).slice(-4),
        };
        saveSession(session);
        return session;
    }

    async function listFactors(sessionTokenHex) {
        const reply = await memphisQuery("list_factors", encBlob(hexToBytes(sessionTokenHex)));
        const dec = decodeResultFactorInfos(reply);
        if (dec.err) throw new Error("list_factors: " + (dec.err.message || dec.err.name));
        return dec.ok.map(r => ({
            factor_id_hex: bytesToHex(r.factor_id),
            kind: r.kind,
            removal_effective_at_ns: r.removal_effective_at_ns === null
                ? null : r.removal_effective_at_ns.toString(),
        }));
    }

    /// First call marks the removal pending (24h veto window); a call after
    /// the window completes it. Returns { status, effective_at_ns? }, or
    /// throws with the canister's RemovalDelayNotElapsed sentence.
    async function removeFactor(sessionTokenHex, factorIdHex) {
        const reply = await memphisCallAwait(
            "remove_factor",
            encTwoBlobs(hexToBytes(sessionTokenHex), hexToBytes(factorIdHex))
        );
        const dec = decodeResultRemoveFactor(reply);
        if (dec.err) {
            if (dec.err.name === "RemovalDelayNotElapsed") {
                const e = new Error("removal is still inside its 24-hour window");
                e.code = "RemovalDelayNotElapsed";
                e.effective_at_ns = dec.err.effective_at_ns ? dec.err.effective_at_ns.toString() : null;
                throw e;
            }
            throw new Error("remove_factor: " + (dec.err.message || dec.err.name));
        }
        return {
            status: dec.ok.status,
            effective_at_ns: dec.ok.effective_at_ns ? dec.ok.effective_at_ns.toString() : null,
        };
    }

    async function cancelFactorRemoval(sessionTokenHex, factorIdHex) {
        const reply = await memphisCallAwait(
            "cancel_factor_removal",
            encTwoBlobs(hexToBytes(sessionTokenHex), hexToBytes(factorIdHex))
        );
        const dec = decodeResultEmpty(reply);
        if (dec.err) throw new Error("cancel_factor_removal: " + (dec.err.message || dec.err.name));
        return true;
    }

    // ── multi-factor registration (three factors, or two with signup_two_factors)
    //
    // The granular pieces let the UI orchestrate a 3-factor signup ceremony
    // (device passkey + second passkey + recovery phrase) over ONE
    // registration challenge. register(name) above stays the 1-factor path
    // for canisters that still accept it; a caller that receives INV-MEM-1
    // retries through these.

    async function beginRegistrationChallenge() {
        const reply = await memphisCallAwait("begin_registration",
            new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0x00, 0x00]));
        const dec = decodeResultBlob(reply);
        if (dec.err) throw new Error("begin_registration: " + (dec.err.message || dec.err.name));
        return dec.ok;
    }

    async function buildDeviceFactor(challenge, label) {
        const f = await webauthnCreate(challenge, label);
        return {
            credential_id: f.credentialId,
            cose_pub_key_bytes: f.cose_pub_key_bytes,
            authenticator_data: f.authenticator_data,
            client_data_json: f.client_data_json,
            signature: f.signature,
            kind: "WebAuthn",
        };
    }

    async function buildRecoveryFactor(challenge, phrase) {
        const R = requireRecoveryModule();
        const identity = await R.deriveIdentity(phrase);
        const blobs = await buildRecoveryAssertion(identity, challenge);
        return {
            credential_id: identity.credentialId,
            cose_pub_key_bytes: identity.cosePubKey,
            authenticator_data: blobs.authenticator_data,
            client_data_json: blobs.client_data_json,
            signature: blobs.signature,
            kind: "RecoveryPhrase",
        };
    }

    async function registerWithFactors(name, factors) {
        const validated = validateName(name);
        const creds = factors
            .filter(f => f.kind !== "RecoveryPhrase" && f.credential_id)
            .map(f => bytesToHex(f.credential_id));
        return await submitRegistration(validated, encVecFactorRegistration(factors), creds);
    }

    // ─── session storage ───────────────────────────────────────────────────
    // VENDORED-PATCH (thebes-games): scope the stored session per app. Every app
    // on the gateway shares the memphis.mercaturaforum.com origin, so the fixed
    // upstream key opened a new app already signed in with another app's
    // session. The page sets MEMPHIS_SESSION_SCOPE (its backend cid) before
    // loading this file. The only divergence from upstream.
    const STORAGE_KEY =
        "memphisSessionV1" +
        (typeof window !== "undefined" && window.MEMPHIS_SESSION_SCOPE
            ? ":" + window.MEMPHIS_SESSION_SCOPE
            : "");

    function loadSession() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return null;
            const s = JSON.parse(raw);
            if (!s.session_token_hex || !s.anchor_id_hex || !s.name) return null;
            // Back-fill display_tag for sessions stored before it existed;
            // the same formula as the canister's display_tag().
            if (!s.display_tag) s.display_tag = s.anchor_id_hex.slice(-4);
            return s;
        } catch (_) { return null; }
    }
    function saveSession(s) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (_) {}
    }
    function clearSession() {
        try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }

    // ─── durable revoke-retry queue (Service Worker) ────────────────────────
    //
    // Shared IndexedDB contract (MUST match sw.js):
    //   db    = "memphis-revoke-db" v1
    //   store = "pending", keyPath "token_hex"
    //   rec   = { token_hex, arg_hex, queued_at_ns, expires_at_ns, attempts }
    //
    // The page writes the entry BEFORE the canister call so a page-close
    // mid-revoke doesn't lose it; the Service Worker drains it with retry.
    const REVOKE_DB = "memphis-revoke-db";
    const REVOKE_DB_VERSION = 1;
    const REVOKE_STORE = "pending";
    const REVOKE_SYNC_TAG = "memphis-revoke-retry";

    function openRevokeDb() {
        return new Promise(function (resolve, reject) {
            if (!global.indexedDB) { reject(new Error("no indexedDB")); return; }
            const req = indexedDB.open(REVOKE_DB, REVOKE_DB_VERSION);
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(REVOKE_STORE)) {
                    db.createObjectStore(REVOKE_STORE, { keyPath: "token_hex" });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
    }

    // keyPath = token_hex → put() overwrites, so the same token never
    // double-queues (acceptance #5 dedup). Fail-soft on any IDB error.
    async function queueRevoke(tokenHex, argHex, expiresAtNs) {
        try {
            const db = await openRevokeDb();
            await new Promise(function (resolve, reject) {
                const tx = db.transaction(REVOKE_STORE, "readwrite");
                tx.objectStore(REVOKE_STORE).put({
                    token_hex: tokenHex,
                    arg_hex: argHex,
                    queued_at_ns: String(BigInt(Date.now()) * 1000000n),
                    expires_at_ns: String(expiresAtNs || "0"),
                    attempts: 0,
                });
                tx.oncomplete = resolve;
                tx.onerror = function () { reject(tx.error); };
            });
        } catch (_) { /* fail-soft: no IDB → revoke is one-shot best-effort */ }
    }

    async function dequeueRevoke(tokenHex) {
        try {
            const db = await openRevokeDb();
            await new Promise(function (resolve, reject) {
                const tx = db.transaction(REVOKE_STORE, "readwrite");
                tx.objectStore(REVOKE_STORE).delete(tokenHex);
                tx.oncomplete = resolve;
                tx.onerror = function () { reject(tx.error); };
            });
        } catch (_) { /* fail-soft */ }
    }

    // Register the Service Worker + wire the page-driven retry triggers
    // (initial drain + window 'online'). Background Sync (Chrome/Edge) handles
    // page-close durability; the message path covers Safari/Firefox while a
    // page is open. Idempotent, safe to call from every page's init.
    function registerRevokeWorker() {
        if (!("serviceWorker" in navigator)) return;
        navigator.serviceWorker.register("sw.js").then(function () {
            // Drain any backlog left from a previous session right away.
            kickRevokeRetry();
            global.addEventListener("online", kickRevokeRetry);
        }).catch(function () { /* SW unavailable (file:// , no-HTTPS) → fail-soft */ });
    }

    function kickRevokeRetry() {
        if (!("serviceWorker" in navigator)) return;
        navigator.serviceWorker.ready.then(function (reg) {
            // Prefer Background Sync, durable across page close.
            if (reg.sync && typeof reg.sync.register === "function") {
                reg.sync.register(REVOKE_SYNC_TAG).catch(function () {});
            }
            // Always also poke the active worker for an immediate drain.
            if (reg.active) reg.active.postMessage({ type: "retry-revokes" });
        }).catch(function () {});
    }

    // Server-side revoke + localStorage clear. Idempotent: if no live session
    // is stored, just clears localStorage and returns. If the canister call
    // fails (network, expired session, bad token), the local copy is still
    // cleared, leaving the UI signed out, and the revoke is durably queued
    // so the Service Worker retries it until the canister confirms or
    // the token naturally expires.
    //
    // Mirrors the canister's end_session, which is itself
    // idempotent against unknown tokens (so re-issuing signOut is safe).
    async function signOut() {
        const s = loadSession();
        clearSession();
        if (!s || !s.session_token_hex) return { ok: true, revoked: false };
        const tokenBytes = hexToBytes(s.session_token_hex);
        const argHex = bytesToHex(encBlob(tokenBytes));
        // Queue BEFORE the network call, survives a page-close mid-revoke.
        await queueRevoke(s.session_token_hex, argHex, s.expires_at_ns);
        try {
            const reply = await memphisCallAwait("end_session", encBlob(tokenBytes));
            const dec = decodeResultEmpty(reply);
            if (dec.err) { kickRevokeRetry(); return { ok: false, revoked: false, err: dec.err }; }
            await dequeueRevoke(s.session_token_hex); // confirmed → drop from queue
            return { ok: true, revoked: true };
        } catch (e) {
            kickRevokeRetry(); // leave queued; the Service Worker retries
            return { ok: false, revoked: false, err: { name: "NetworkError", message: String(e && e.message || e) } };
        }
    }


    // Mint an ORIGIN-SCOPED credential from a master session.
    //
    // This is what an app is given. The master session token stays on the
    // Memphis origin and is never handed out: a token bound to one origin is
    // inert everywhere else, so an app cannot use it to authenticate as its own
    // users at some other app.
    //
    // `ttlNs` defaults to the u64 maximum, which does NOT mean "forever", the
    // canister clamps to min(requested, its own ceiling, the parent's remaining
    // life). Asking for the maximum is how to say "for as long as the session I
    // came from lives" without this client knowing the canister's clock scaling.
    async function issueScopedSession(sessionToken, origin, ttlNs) {
        if (!origin) throw new Error("issueScopedSession: an origin is required");
        const ttl = (ttlNs === undefined || ttlNs === null) ? 0xffffffffffffffffn : ttlNs;
        const reply = await memphisCallAwait(
            "issue_scoped_session", encScopedSessionArgs(sessionToken, origin, ttl));
        const dec = decodeResultBlob(reply);
        if (dec.err) {
            const e = new Error("issue_scoped_session: " + (dec.err.message || dec.err.name));
            e.code = dec.err.name;
            throw e;
        }
        return { scoped_token: dec.ok, scoped_token_hex: bytesToHex(dec.ok) };
    }

    // ─── P4: staying signed in ─────────────────────────────────────────────
    // A scoped session lasts 30 real minutes. A refresh credential lets the app
    // mint a fresh one for weeks without another passkey ceremony, and is
    // deliberately weak: pinned to this one origin, able to mint only short
    // access tokens for it, and never a master session.
    async function issueRefresh(sessionToken, origin) {
        if (!origin) throw new Error("issueRefresh: an origin is required");
        const reply = await memphisCallAwait(
            "issue_refresh", encBlobTextArgs(sessionToken, origin));
        const dec = decodeResultRecordFields(reply, [
            ["refresh_token", "blob"],
            ["expires_at_ns", "nat64"],
            ["absolute_expires_at_ns", "nat64"],
        ]);
        if (dec.err) {
            const e = new Error("issue_refresh: " + (dec.err.message || dec.err.name));
            e.code = dec.err.name;
            throw e;
        }
        return {
            refresh_token_hex: bytesToHex(dec.ok.refresh_token),
            expires_at_ns: dec.ok.expires_at_ns.toString(),
            absolute_expires_at_ns: dec.ok.absolute_expires_at_ns.toString(),
        };
    }

    // Rotate the chain one step. BOTH halves are new and the presented refresh
    // token is dead the moment this returns, so a caller that stores only the
    // access token has silently ended its own chain, store both or neither.
    // Presenting a spent token again revokes the whole chain, by design: the
    // only safe reading of a replay is that it was stolen.
    async function exchangeRefresh(refreshToken, origin) {
        if (!origin) throw new Error("exchangeRefresh: an origin is required");
        const reply = await memphisCallAwait(
            "exchange_refresh", encBlobTextArgs(refreshToken, origin));
        const dec = decodeResultRecordFields(reply, [
            ["session_token", "blob"],
            ["expires_at_ns", "nat64"],
            ["refresh_token", "blob"],
            ["refresh_expires_at_ns", "nat64"],
        ]);
        if (dec.err) {
            const e = new Error("exchange_refresh: " + (dec.err.message || dec.err.name));
            e.code = dec.err.name;
            throw e;
        }
        return {
            scoped_token_hex: bytesToHex(dec.ok.session_token),
            expires_at_ns: dec.ok.expires_at_ns.toString(),
            refresh_token_hex: bytesToHex(dec.ok.refresh_token),
            refresh_expires_at_ns: dec.ok.refresh_expires_at_ns.toString(),
        };
    }

    // ─── sign a computer in from a phone (device link) ─────────────────────
    //
    // A computer that holds no passkey (no Windows Hello, no Bluetooth for the
    // hybrid QR) is approved by a phone that does: the RFC 8628 device grant,
    // the shape WhatsApp and Signal use for linked devices.
    //   computer: beginDeviceLink(origin) -> QR of the link + a six-symbol code;
    //             it keeps a 32-byte secret and sent Memphis only its hash.
    //   phone:    approveDeviceLink(link, code): the person types the code off
    //             the computer and approves with a passkey over this link's own
    //             challenge.
    //   computer: claimDeviceLink(link) with the secret -> an access token and a
    //             refresh chain for `origin` only, never a master session.
    // Whoever photographs the QR has the link id, not the secret, so cannot
    // claim it. Needs a Memphis that lists `device_link`.
    const LINK_SECRET_DOMAIN = utf8.encode("MEMPHIS-DEVICE-LINK-SECRET-V1");
    const LINK_CODE_ALPHABET = "ACDEFGHJKMNPQRTUVWXY34679";
    const LINK_CALL = { remember: false };

    function linkError(err, credentialId) {
        const n = err.name, m = err.message || "";
        if (n === "ChallengeExpired") return typedError("MemphisLinkExpired", "This sign-in request has ended. The computer shows a new code by itself: scan that one.");
        if (n === "SessionExpired") return typedError("MemphisLinkSignedOut", "The identity was signed out everywhere after the phone approved, so this sign-in was cancelled. Scan the new code to sign in again.");
        if (/does not match/.test(m)) return typedError("MemphisLinkWrongCode", "That code does not match the one on the computer. Check it and type it again.");
        if (/too many wrong codes/.test(m)) return typedError("MemphisLinkClosed", "Too many wrong codes, so this request was closed. Start again on the computer.");
        if (/already approved/.test(m)) return typedError("MemphisLinkApproved", "This request has already been approved.");
        if (/different request/.test(m)) return typedError("MemphisLinkMismatch", "The passkey answered a different request. Scan the code on the computer again.");
        return typedError("MemphisLinkRefused", "Memphis refused this step: " + (m || n) + ".", { detail: n, credentialIdHex: credentialId ? bytesToHex(credentialId) : null });
    }

    /** What a person typed, as Memphis compares it: letters and digits only,
     *  upper case ("k7q-4mx" -> "K7Q4MX"). */
    function normaliseLinkCode(raw) {
        return String(raw || "").replace(/[^0-9a-z]/gi, "").toUpperCase();
    }

    /** On the computer: open a request for `origin`. The returned object holds
     *  the secret; keep it in memory only, and pass it to claimDeviceLink. */
    async function beginDeviceLink(origin) {
        if (!(await hasCapability("device_link"))) throw typedError("MemphisNotSupported", "This Memphis does not offer sign-in from a phone yet.");
        if (!origin) throw new Error("beginDeviceLink: an origin is required");
        const secret = randomBytes(32);
        const secretHash = await sha256b(concat(LINK_SECRET_DOMAIN, secret));
        const reply = await memphisCallAwait("begin_device_link", encBlobTextArgs(secretHash, origin), LINK_CALL);
        const dec = decodeResultRecordAny(reply, [["link_id", "blob"], ["code", "text"], ["expires_at_ns", "nat64"]]);
        if (dec.err) throw linkError(dec.err);
        return { link_id_hex: bytesToHex(dec.ok.link_id), code: dec.ok.code, origin, secret };
    }

    /** The request as Memphis holds it: { origin, approved, approve_challenge },
     *  or null when it is unknown or has ended. Never carries the code. */
    async function deviceLinkInfo(linkIdHex) {
        const rec = decodeOptRecord(await memphisQuery("device_link_info", encBlob(hexToBytes(linkIdHex))), [
            ["origin", "text"], ["expires_at_ns", "nat64"], ["approved", "bool"], ["approve_challenge", "blob"],
        ]);
        return rec ? { origin: rec.origin, approved: rec.approved, approve_challenge: rec.approve_challenge } : null;
    }

    /** On the computer: collect the sign-in. null = not approved yet (keep
     *  polling). One shot: a successful claim ends the link. */
    async function claimDeviceLink(link) {
        const reply = await memphisCallAwait("claim_device_link", encTwoBlobs(hexToBytes(link.link_id_hex), link.secret), LINK_CALL);
        const dec = decodeResultRecordAny(reply, [
            ["session_token", "blob"], ["expires_at_ns", "nat64"],
            ["refresh_token", "blob"], ["refresh_expires_at_ns", "nat64"], ["refresh_absolute_expires_at_ns", "nat64"],
            ["anchor_id", "blob"], ["name", "opttext"],
        ]);
        if (dec.err) {
            if (dec.err.name === "NotAuthenticated") return null;
            throw linkError(dec.err);
        }
        const r = dec.ok;
        return {
            name: r.name,
            anchor_id_hex: bytesToHex(r.anchor_id),
            origin: link.origin,
            scoped_token_hex: bytesToHex(r.session_token),
            expires_at_ns: r.expires_at_ns.toString(),
            refresh_token_hex: bytesToHex(r.refresh_token),
            refresh_expires_at_ns: r.refresh_expires_at_ns.toString(),
            refresh_absolute_expires_at_ns: r.refresh_absolute_expires_at_ns.toString(),
        };
    }

    /** On the phone: approve the computer's request with the code read off its
     *  screen and a passkey on this phone. Returns { origin, name }. */
    async function approveDeviceLink(linkIdHex, rawCode) {
        const code = normaliseLinkCode(rawCode);
        if (code.length !== 6 || [...code].some(c => !LINK_CODE_ALPHABET.includes(c))) {
            throw typedError("MemphisLinkWrongCode", "The code is six letters and digits, as shown on the computer. Check it and type it again.");
        }
        // The phone may ask a node that has not yet seen the request the
        // computer opened a moment ago: a miss is asked again before it is
        // believed.
        let info = await deviceLinkInfo(linkIdHex);
        for (const wait of SEQ_RETRY_WAITS_MS) {
            if (info) break;
            await sleep(wait);
            info = await deviceLinkInfo(linkIdHex);
        }
        if (!info) throw linkError({ name: "ChallengeExpired" });
        if (info.approved) throw linkError({ name: "InvalidArgument", message: "already approved" });
        const assertion = await webauthnGet(info.approve_challenge, []);
        await checkPresentedPasskey(assertion.credentialId, null, null);
        emitProgress("The network is confirming your approval.");
        const reply = await memphisCallAwait("approve_device_link", encLinkApprovalArgs(hexToBytes(linkIdHex), code, {
            credential_id: assertion.credentialId,
            authenticator_data: assertion.authenticatorData,
            client_data_json: assertion.clientDataJSON,
            signature: assertion.signature,
        }), LINK_CALL);
        const dec = decodeResultRecordAny(reply, [["origin", "text"], ["name", "opttext"]]);
        if (dec.err) {
            if (dec.err.name === "FactorNotFound") throw await authenticateRefusal(dec.err, assertion.credentialId, null);
            throw linkError(dec.err, assertion.credentialId);
        }
        return { origin: dec.ok.origin, name: dec.ok.name };
    }

    /** The passkey ids of an anchor, for allowCredentials in a handle sign-in,
     *  so the device offers only this identity's passkeys. [] when Memphis
     *  cannot say (an older build, or the read failed): the device then offers
     *  every passkey it holds, as before. */
    async function credentialsForAnchor(anchorBytes) {
        try {
            if (!(await hasCapability("credentials_for_anchor"))) return [];
            return decodeVecBlob(await memphisQuery("credentials_for_anchor", encBlob(anchorBytes)));
        } catch (_) { return []; }
    }

    global.MemphisPasskey = {
        // Sign a computer in from a phone (canister capability "device_link").
        beginDeviceLink,
        deviceLinkInfo,
        claimDeviceLink,
        approveDeviceLink,
        issueRefresh,
        exchangeRefresh,
        issueScopedSession,
        register,
        signIn,
        signInOrRegister,
        lookupAnchor,
        lookupName: lookupNameToPrincipal,
        nameForPrincipal,
        loadSession,
        saveSession,
        clearSession,
        signOut,
        registerRevokeWorker,
        validateName,
        // P2, factor lifecycle (identity durability).
        addDevice,
        setupRecoveryPhrase,
        signInWithRecoveryPhrase,
        listFactors,
        removeFactor,
        cancelFactorRemoval,
        // Granular multi-factor signup ceremony pieces.
        beginRegistrationChallenge,
        buildDeviceFactor,
        buildRecoveryFactor,
        registerWithFactors,
        // A sign-up attempt that registered nothing: drop the passkeys it saved.
        forgetUnregisteredPasskeys,
        // A registration this browser did not confirm: finish it, or ask.
        resumePendingRegistration,
        pendingRegistration,
        // Sign in with the passkey on this device, no handle (canister permitting).
        signInDiscoverable,
        capabilities,
        hasCapability,
        // Stage text while a step waits on the network or the device.
        onProgress,
        // Lower-level helpers, exposed for diagnostics.
        _memphisCallAwait: memphisCallAwait,
        _memphisQuery: memphisQuery,
        _bytesToHex: bytesToHex,
        _noteSeq: noteSeq,
    };
})(window);
