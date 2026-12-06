# passkey.js, recovery.js, noble-ed25519-3.1.0.js — provenance

All three are the Memphis team's runtime files, copied **unchanged** from the
Memphis connect page except for one line in `passkey.js` (below).

- **copied from**: `canisters/memphis/connect-page/public/` on upstream branch
  `feat/memphis-device-link-oct26` (tip `040b9d57e`, 2026-10-27), on
  2026-12-06. The connect page README: these are "the SDK's runtime files: an
  app ships a copy of them, never a fork."
- **identical to what production serves** at
  `https://memphis.mercaturaforum.com/connect/` (checked 2026-12-06):
  - `passkey.js` upstream md5 `551b62f44fe252bfa1b4192d7d6f5f11`
    (this copy, patched: `38444d0d6a9e3d2936087eccc58cdb4c`)
  - `recovery.js` `6e1a973a1ca6886e68c3d9259a222160` (unchanged)
  - `noble-ed25519-3.1.0.js` `6f0782fbfab9dd208434ce300ebe70bc` (unchanged;
    passkey.js imports it from beside itself to sign where WebCrypto lacks
    Ed25519)
- **talks to**: Memphis canister **cid 921** via the boundary. Every update
  is Ed25519-signed (substrate V150 refuses an unsigned named sender).

## Why this replaced the July copy

Live Memphis refuses a one-factor identity: `register` with one passkey
answers `INV-MEM-1 … a new identity requires at least 2 distinct factors`
(probed 2026-12-06). The July client could only register one passkey, so
nobody could create an identity here. This client carries the multi-factor
ceremony (`beginRegistrationChallenge`, `buildDeviceFactor`,
`buildRecoveryFactor` from `recovery.js`, `registerWithFactors`) and phrase
sign-in (`signInWithRecoveryPhrase`); `useMemphis.ts` drives them the way the
connect page does. The July copy's patches — error decoding, transient
tolerance, ChallengeExpired diagnosis, signed calls — are all handled upstream
now, so they were dropped.

## The one divergence: per-app session scope

`STORAGE_KEY` is `memphisSessionV1:<scope>` when the page sets
`window.MEMPHIS_SESSION_SCOPE` (the backend cid, set in index.html before
the script tags). `localStorage` is keyed by ORIGIN, not path, and every app
deployed to the gateway shares one origin (`/_/raw/<cid>/`) — so upstream's
fixed key opens a brand-new app **already signed in with another app's
session**. Observed live in July.

Does NOT change on-chain identity: Memphis derives the per-app principal
from `location.origin`, so two apps on one gateway host still resolve to
the same identity.

## The RP_ID constraint (read before debugging sign-in)

`passkey.js` pins `RP_ID = "memphis.mercaturaforum.com"`. WebAuthn requires
the relying-party id to match the page's origin (or be a registrable
suffix of it). Consequences:

- ✅ **Served from the gateway** (`https://memphis.mercaturaforum.com/_/raw/<cid>/index.html`)
  — same origin, passkeys work.
- ❌ **`npm run dev` / `vite preview` on localhost** — origin mismatch, the
  browser refuses the credential ("The relying party ID is not a registrable
  domain suffix of…"). Everything up to the passkey prompt can be exercised
  locally; the ceremony itself only on a deployed build.

## Refreshing

Re-copy all three from the connect page (`/connect/<file>` on production, or
the upstream branch above), re-apply the session-scope line in `passkey.js`,
and update the md5s here.
