// Multiplayer lobby: host or join a room (public or private), wish for
// a role, ready up, and descend together. Overlays the menu screen.
//
// Polling (basra cadence): room status every 1.5s, the public room list
// every 2.5s, a presence ping every 10s. The transition into the game
// fires for both players when their poll sees phase === 'playing'.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ArrowLeft, Copy, Ghost, Globe, KeyRound, Play, Shuffle, Skull, User, Users, X } from 'lucide-react';
import {
  createPresenceTracker,
  createRoom,
  joinRoom,
  leaveRoom,
  listPublicRooms,
  pingRoom,
  roomStatus,
  setActiveRoom,
  setReady,
  setRole,
  startMatch,
  PING_MS,
  type MpSession,
  type PublicRoom,
  type Role,
  type RolePick,
  type RoomStatus,
} from '../lib/multiplayer';

const POLL_MS = 1500;
const LIST_POLL_MS = 2500;

type Stage = 'choose' | 'joinPrivate' | 'joinPublic' | 'room';

const PICKS: { pick: RolePick; label: string; icon: typeof User }[] = [
  { pick: 'prisoner', label: 'Prisoner', icon: User },
  { pick: 'monster', label: 'Monster', icon: Ghost },
  { pick: 'random', label: 'Random', icon: Shuffle },
];

function pickLabel(pick: RolePick | undefined): string {
  switch (pick) {
    case 'prisoner': return 'wants the prisoner';
    case 'monster': return 'wants the monster';
    default: return 'leaves it to fate';
  }
}

export function LobbyScreen({
  playerName,
  initialRoom,
  onEnterGame,
  onClose,
}: {
  playerName: string;
  /** Re-enter an existing room (rematch flow) instead of starting fresh. */
  initialRoom?: { roomId: string; seat: 'host' | 'guest' } | null;
  onEnterGame: (session: MpSession) => void;
  onClose: () => void;
}) {
  const [stage, setStage] = useState<Stage>(initialRoom ? 'room' : 'choose');
  const [roomId, setRoomId] = useState(initialRoom?.roomId ?? '');
  const [seat, setSeat] = useState<'host' | 'guest'>(initialRoom?.seat ?? 'host');
  const [status, setStatus] = useState<RoomStatus | null>(null);
  const [publicRooms, setPublicRooms] = useState<PublicRoom[] | null>(null);
  const [joinInput, setJoinInput] = useState('');
  const [myPick, setMyPick] = useState<RolePick>('random');
  const [readyPending, setReadyPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const otherGone = useRef<((s: RoomStatus) => boolean) | null>(null);
  const enterGuard = useRef(false);
  // The server remembers role wishes across rematches; adopt its value
  // until the player clicks a chip themselves.
  const myPickTouched = useRef(false);

  const maybeEnter = useCallback(
    (s: RoomStatus) => {
      if (s.phase !== 'playing' || enterGuard.current) return;
      if (!s.mazeSeed || !s.hostRole) return;
      enterGuard.current = true;
      const isHost = seat === 'host';
      const myRole: Role = isHost
        ? s.hostRole
        : s.hostRole === 'monster' ? 'prisoner' : 'monster';
      onEnterGame({
        roomId,
        role: myRole,
        isHost,
        seed: s.mazeSeed,
        myName: isHost ? (s.hostName ?? playerName) : (s.guestName ?? playerName),
        oppName: isHost ? (s.guestName ?? 'The other soul') : (s.hostName ?? 'The other soul'),
      });
    },
    [seat, roomId, playerName, onEnterGame]
  );

  // Room polling + presence ping while seated in a lobby.
  useEffect(() => {
    if (stage !== 'room' || !roomId) return;
    setActiveRoom(roomId);
    otherGone.current = createPresenceTracker(seat === 'host' ? 'guest' : 'host');
    let cancelled = false;
    const tick = async () => {
      try {
        const s = await roomStatus(roomId);
        if (cancelled) return;
        setStatus(s);
        if (!myPickTouched.current && s.phase === 'lobby') {
          const serverPick = seat === 'host' ? s.hostPick : s.guestPick;
          if (serverPick) setMyPick(serverPick);
        }
        if (s.phase === 'dead' || s.phase === 'gone') {
          setError('The room has closed.');
          return;
        }
        if (otherGone.current?.(s)) {
          setError('The other soul vanished.');
          return;
        }
        maybeEnter(s);
      } catch {
        /* transient poll failure — keep trying */
      }
    };
    void tick();
    void pingRoom(roomId).catch(() => {});
    const iv = setInterval(() => void tick(), POLL_MS);
    const pingIv = setInterval(() => void pingRoom(roomId).catch(() => {}), PING_MS);
    return () => {
      cancelled = true;
      clearInterval(iv);
      clearInterval(pingIv);
    };
  }, [stage, roomId, seat, maybeEnter]);

  // Public room list polling while browsing.
  useEffect(() => {
    if (stage !== 'joinPublic') return;
    setPublicRooms(null);
    let cancelled = false;
    const tick = async () => {
      try {
        const rooms = await listPublicRooms();
        if (!cancelled) setPublicRooms(rooms);
      } catch {
        /* transient poll failure — keep trying */
      }
    };
    void tick();
    const iv = setInterval(() => void tick(), LIST_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [stage]);

  const enterRoom = (id: string, as: 'host' | 'guest') => {
    enterGuard.current = false;
    myPickTouched.current = false;
    setRoomId(id);
    setSeat(as);
    setStatus(null);
    setMyPick('random');
    setReadyPending(false);
    setError('');
    setStage('room');
  };

  const host = async (isPublic: boolean) => {
    setBusy(true);
    setError('');
    try {
      const id = await createRoom(playerName, isPublic);
      enterRoom(id, 'host');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const join = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await joinRoom(id, playerName);
      enterRoom(id, 'guest');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const wishRole = (pick: RolePick) => {
    if (busy || pick === myPick) return;
    myPickTouched.current = true;
    setMyPick(pick);
    void setRole(roomId, pick).catch(() => {});
  };

  // The polled status is the source of truth for the ready flag; the
  // pending guard just stops double-clicks while the call is in flight.
  const toggleReady = (current: boolean) => {
    if (readyPending) return;
    setReadyPending(true);
    void setReady(roomId, !current)
      .catch(() => {})
      .finally(() => setReadyPending(false));
  };

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      await startMatch(roomId);
      // The poll notices phase === 'playing' and enters for us.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const leave = (backTo: Stage = 'choose') => {
    if (roomId) {
      setActiveRoom(null);
      void leaveRoom(roomId).catch(() => {});
    }
    setRoomId('');
    setStatus(null);
    setError('');
    setStage(backTo);
  };

  const copyCode = () => {
    void navigator.clipboard?.writeText(roomId).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const bothSeated = !!status?.guestName;
  const bothReady = !!status?.hostReady && !!status?.guestReady;
  const iAmReady = seat === 'host' ? !!status?.hostReady : !!status?.guestReady;
  const conflict =
    bothSeated &&
    (status?.hostPick === status?.guestPick ||
      status?.hostPick === 'random' ||
      status?.guestPick === 'random');

  const seatRow = (name: string | null | undefined, pick: RolePick | undefined, isReady: boolean, label: string) => (
    <div className="flex items-center justify-between bg-black/50 border border-horror-red/25 rounded px-3 py-2">
      <div className="min-w-0">
        <p className="text-sm text-white/90 truncate">
          {name || <span className="text-muted-foreground/60">Waiting for a second soul...</span>}
          {name && <span className="ml-2 text-[10px] uppercase tracking-wider text-muted-foreground/70">{label}</span>}
        </p>
        {name && <p className="text-[11px] text-muted-foreground">{pickLabel(pick)}</p>}
      </div>
      {name && (
        <span className={`text-[10px] uppercase tracking-[0.15em] ${isReady ? 'horror-text font-semibold' : 'text-muted-foreground/60'}`}>
          {isReady ? 'ready' : 'not ready'}
        </span>
      )}
    </div>
  );

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 overflow-y-auto">
      <Card className="bg-black/70 border-2 border-horror-red/60 shadow-horror max-w-md w-full">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="font-horror text-2xl md:text-3xl horror-text flex items-center">
              <Users className="w-5 h-5 md:w-6 md:h-6 mr-3" />
              Shared Purgatory
            </CardTitle>
            <button
              onClick={() => { leave(); onClose(); }}
              className="text-muted-foreground/70 hover:text-horror-red transition-colors"
              title="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {stage === 'choose' && (
            <>
              <p className="text-xs text-muted-foreground">
                Two souls, one maze. One runs, one hunts.
              </p>
              <div className="flex flex-col gap-2">
                <Button onClick={() => void host(true)} disabled={busy} className="bg-horror-red hover:bg-horror-red/85 text-white justify-start">
                  <Globe className="w-4 h-4 mr-2" />
                  Host a public room
                </Button>
                <Button onClick={() => void host(false)} disabled={busy} variant="outline" className="border-horror-red/50 justify-start">
                  <KeyRound className="w-4 h-4 mr-2" />
                  Host a private room
                </Button>
                <Button onClick={() => { setError(''); setStage('joinPublic'); }} disabled={busy} variant="outline" className="border-horror-red/50 justify-start">
                  <Users className="w-4 h-4 mr-2" />
                  Browse public rooms
                </Button>
                <Button onClick={() => { setError(''); setStage('joinPrivate'); }} disabled={busy} variant="outline" className="border-horror-red/50 justify-start">
                  <Skull className="w-4 h-4 mr-2" />
                  Join with a code
                </Button>
              </div>
              {error && <p className="text-[11px] text-horror-red">{error}</p>}
            </>
          )}

          {stage === 'joinPrivate' && (
            <>
              <p className="text-xs text-muted-foreground">Enter the 6-character room code.</p>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const id = joinInput.trim().toUpperCase();
                  if (id.length !== 6) {
                    setError('Room codes are 6 characters.');
                    return;
                  }
                  void join(id);
                }}
              >
                <input
                  value={joinInput}
                  onChange={(e) => { setJoinInput(e.target.value.toUpperCase()); setError(''); }}
                  placeholder="ABC234"
                  maxLength={6}
                  autoFocus
                  className="flex-1 min-w-0 bg-black/60 border border-horror-red/40 rounded px-3 py-2 text-sm tracking-[0.3em] text-white uppercase placeholder:text-muted-foreground/40 placeholder:tracking-[0.3em] focus:outline-none focus:border-horror-red"
                />
                <Button type="submit" disabled={busy || joinInput.trim().length !== 6} className="bg-horror-red hover:bg-horror-red/85 text-white">
                  {busy ? 'Joining' : 'Join'}
                </Button>
              </form>
              {error && <p className="text-[11px] text-horror-red">{error}</p>}
              <Button onClick={() => setStage('choose')} variant="outline" size="sm" className="text-xs">
                <ArrowLeft className="w-3.5 h-3.5 mr-1.5" />
                Back
              </Button>
            </>
          )}

          {stage === 'joinPublic' && (
            <>
              <p className="text-xs text-muted-foreground">Open rooms, waiting for a second soul.</p>
              {publicRooms === null ? (
                <p className="text-[11px] text-muted-foreground/60">Listening at the door...</p>
              ) : publicRooms.length === 0 ? (
                <p className="text-[11px] text-muted-foreground/60">
                  No open rooms right now. Host one and something will come.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-56 overflow-y-auto">
                  {publicRooms.map((r) => (
                    <div key={r.roomId} className="flex items-center justify-between bg-black/50 border border-horror-red/25 rounded px-3 py-2">
                      <span className="text-sm text-white/90 truncate mr-2">{r.hostName}</span>
                      <Button onClick={() => void join(r.roomId)} disabled={busy} size="sm" className="bg-horror-red hover:bg-horror-red/85 text-white text-xs">
                        Join
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {error && <p className="text-[11px] text-horror-red">{error}</p>}
              <Button onClick={() => setStage('choose')} variant="outline" size="sm" className="text-xs">
                <ArrowLeft className="w-3.5 h-3.5 mr-1.5" />
                Back
              </Button>
            </>
          )}

          {stage === 'room' && (
            <>
              {status?.isPublic === false && (
                <button
                  onClick={copyCode}
                  className="w-full flex items-center justify-center gap-2 bg-black/60 border border-horror-red/40 rounded px-3 py-2 hover:border-horror-red transition-colors"
                  title="Copy room code"
                >
                  <span className="font-horror text-2xl tracking-[0.35em] horror-text">{roomId}</span>
                  <Copy className="w-4 h-4 text-muted-foreground" />
                  {copied && <span className="text-[10px] text-muted-foreground">copied</span>}
                </button>
              )}
              {status?.isPublic !== false && (
                <p className="text-[11px] text-muted-foreground text-center uppercase tracking-[0.25em]">Public room</p>
              )}

              <div className="space-y-1.5">
                {seatRow(status?.hostName, status?.hostPick, !!status?.hostReady, seat === 'host' ? 'you' : 'host')}
                {seatRow(status?.guestName, status?.guestPick, !!status?.guestReady, seat === 'guest' ? 'you' : 'guest')}
              </div>

              <div>
                <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground mb-1.5">Your fate</p>
                <div className="grid grid-cols-3 gap-1.5">
                  {PICKS.map(({ pick, label, icon: Icon }) => (
                    <button
                      key={pick}
                      onClick={() => wishRole(pick)}
                      className={`flex flex-col items-center gap-1 rounded border px-2 py-2 text-xs transition-colors ${
                        myPick === pick
                          ? 'border-horror-red bg-horror-red/20 text-white shadow-horror'
                          : 'border-horror-red/30 bg-black/50 text-muted-foreground hover:border-horror-red/60'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      {label}
                    </button>
                  ))}
                </div>
                {conflict && (
                  <p className="mt-1.5 text-[10px] text-muted-foreground/70">
                    If you both want the same fate, the maze decides.
                  </p>
                )}
              </div>

              {error ? (
                <div className="space-y-2">
                  <p className="text-[11px] text-horror-red">{error}</p>
                  <Button onClick={() => leave()} variant="outline" size="sm" className="text-xs">
                    <ArrowLeft className="w-3.5 h-3.5 mr-1.5" />
                    Back
                  </Button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <Button
                    onClick={() => toggleReady(iAmReady)}
                    disabled={readyPending}
                    variant={iAmReady ? 'outline' : 'default'}
                    className={iAmReady ? 'flex-1 border-horror-red/50' : 'flex-1 bg-horror-red hover:bg-horror-red/85 text-white'}
                  >
                    {readyPending ? '...' : iAmReady ? 'Not ready' : 'Ready'}
                  </Button>
                  {seat === 'host' && (
                    <Button
                      onClick={() => void start()}
                      disabled={busy || !bothSeated || !bothReady}
                      className="flex-1 bg-horror-red hover:bg-horror-red/85 text-white disabled:opacity-40"
                      title={!bothSeated ? 'Waiting for a second player' : !bothReady ? 'Both players must be ready' : 'Begin'}
                    >
                      <Play className="w-4 h-4 mr-2" />
                      {busy ? 'Starting' : 'Begin'}
                    </Button>
                  )}
                  <Button onClick={() => leave()} variant="outline" className="border-horror-red/40" title="Leave room">
                    <X className="w-4 h-4" />
                  </Button>
                </div>
              )}
              {seat === 'guest' && bothReady && !error && (
                <p className="text-[10px] text-muted-foreground/70 text-center">Waiting for the host to begin...</p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
