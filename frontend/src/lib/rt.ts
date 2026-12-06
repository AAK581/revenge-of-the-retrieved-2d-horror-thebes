// RT lane client — the boundary's ephemeral realtime relay.
//
// One WebSocket to the same gateway that serves this page:
//   ws(s)://<host>/api/v1/rt/ws?room=<roomId>&peer=<sender>
// Every text frame we send is relayed verbatim to the other member(s)
// of the room; control frames from the boundary look like
//   {"__rt":"join"|"leave","peer":"...","n":<count>}.
// Frames never touch consensus — this is the data plane; the chain
// stays the control plane (lobby, roles, results, presence).
//
// Reconnects with capped backoff until close() is called. Senders
// should treat send() returning false as "not connected right now" and
// rely on the chain relay fallback.

export interface RtChannel {
  open(): boolean;
  /** Number of peers currently in the room (including us), best known. */
  peers(): number;
  send(text: string): boolean;
  close(): void;
}

export function createRtChannel(opts: {
  room: string;
  peer: string;
  /** A relayed game/data frame (never __rt control frames). */
  onFrame: (text: string) => void;
  /** Fires on join/leave with the room's member count. */
  onPeers?: (n: number, kind: 'join' | 'leave', peer: string) => void;
  onOpen?: () => void;
  onClose?: () => void;
}): RtChannel {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/api/v1/rt/ws?room=${encodeURIComponent(
    opts.room
  )}&peer=${encodeURIComponent(opts.peer)}`;

  let ws: WebSocket | null = null;
  let opened = false;
  let closed = false;
  let peerCount = 0;
  let backoff = 500;

  const connect = () => {
    if (closed) return;
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }
    ws.onopen = () => {
      opened = true;
      backoff = 500;
      opts.onOpen?.();
    };
    ws.onmessage = (e) => {
      const text = String(e.data);
      if (text.startsWith('{"__rt"')) {
        try {
          const c = JSON.parse(text) as { __rt: 'join' | 'leave'; peer: string; n: number };
          peerCount = c.n;
          opts.onPeers?.(c.n, c.__rt, c.peer);
        } catch {
          /* malformed control frame — ignore */
        }
        return;
      }
      opts.onFrame(text);
    };
    ws.onclose = () => {
      const was = opened;
      opened = false;
      peerCount = 0;
      if (was) opts.onClose?.();
      scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose follows; nothing to do here
    };
  };

  const scheduleReconnect = () => {
    if (closed) return;
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 5000);
  };

  connect();

  return {
    open: () => opened,
    peers: () => peerCount,
    send: (text) => {
      if (!opened || !ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(text);
        return true;
      } catch {
        return false;
      }
    },
    close: () => {
      closed = true;
      opened = false;
      try {
        ws?.close();
      } catch {
        /* already closing */
      }
    },
  };
}
