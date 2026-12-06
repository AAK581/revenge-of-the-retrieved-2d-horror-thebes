# Revenge of The Retrieved 2D — on Thebes

A top-down 2D horror maze game, served entirely from the **Thebes**
substrate. Navigate a procedurally generated maze with only a flashlight
cone, collect five crimson gems, and evade the monster hunting you with
BFS pathfinding. Works on desktop (WASD/arrows) and mobile (virtual
joystick, landscape mode).

The game runs client-side in a `<canvas>`; the chain keeps the global
tally — every run, escape, and capture is an on-chain update, and the
menu screen shows how many souls entered the maze and how many made it
out.

## Deploy

```bash
thebes-deploy identity new default   # once per machine
thebes-deploy setup                  # checks moc / mops / npm as needed
thebes-deploy deploy                 # build + install + upload + verify
```

`thebes.toml` is the single source of truth: which network, which
canisters, how they build, who signs. The canister ids in it were
pre-allocated when this project was created, so the frontend already
knows how to reach its backend.

The default network is the localhost chain (`thebes-deploy start` runs
it); ship to the real network with `--network wan-experimental`.

## Talk to the backend from the CLI

```bash
thebes-deploy query backend get_stats
thebes-deploy call  backend record_run
thebes-deploy call  backend record_escape
thebes-deploy call  backend record_capture
```

`get_stats` answers a JSON text —
`{"runs":N,"escapes":N,"captures":N}` — because the starter `thebes.ts`
client decodes Candid primitives only.

## Where the app is served

After `deploy`, the frontend bundle is served through the boundary at:

```
<gateway>/_/raw/<frontend-cid>/index.html
```

The exact URL (with your cid filled in) is printed at the end of every
`thebes-deploy deploy` run.

## Troubleshooting

**Motoko build fails with `moc: could not find a Qt installation`** —
your PATH's `moc` is Qt's meta-object compiler, not the Motoko compiler
(they share a name; Qt's usually sits at `/usr/bin/moc`). `thebes-deploy
setup` reports this as `wrong tool`. Fix by putting the real compiler
first on PATH, or let mops manage it: `mops toolchain init &&
mops toolchain use moc`.

**Keep `--legacy-persistence` in the build line.** `deploy` upgrades in
place, and an upgrade carries the canister's *stable* memory to a fresh
instance of the new module. `moc --legacy-persistence` — which
`thebes.toml` already uses — compiles for exactly that: the counter
`var`s in `backend/Backend.mo` are serialised into stable memory at the
upgrade hook and read back, so the tally survives a code change. moc's
default keeps state in *main* memory, which this platform does not
retain across upgrades, and would come back up blank. Remove the flag
and `deploy --upgrade` refuses rather than wiping you quietly.

## Layout

```
thebes.toml        deploy manifest — the single source of truth
backend/           stats canister (Motoko, mo:core)
frontend/          React + Vite + Tailwind game client
  src/components/MazeGame.tsx   the entire game: maze gen, monster AI,
                                lighting, joystick, jumpscare
  src/lib/stats.ts              on-chain tally client (serialized updates)
  src/thebes.ts                 hand-rolled wire client (query/call/receipt)
  public/assets/                sprites, tiles, and audio
  asset_canister.wasm           the asset-serving canister for the frontend
```
