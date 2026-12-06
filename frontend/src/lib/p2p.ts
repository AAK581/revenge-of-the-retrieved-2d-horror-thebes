// WebRTC P2P transport — the fastest tier of the multiplayer stack.
//
// The host offers, the guest answers. Signaling (one SDP blob each way,
// ICE candidates inline) travels over the RT lane as
//   {"sig":{"type":"offer"|"answer","sdp":"..."}}
// frames — instant, so vanilla (non-trickle) ICE is fine: we wait for
// gathering to complete (4s cap) and ship ONE blob per side.
//
// The DataChannel is unreliable + unordered (UDP-like): NetState frames
// carry a `t` counter and the receiver drops stale ones, and event
// fields persist in every subsequent frame, so loss and reorder are
// harmless. STUN only, no TURN — when a NAT pair can't connect, the
// game silently stays on the RT lane / chain relay tiers.

export interface P2PHandle {
  open(): boolean;
  send(text: string): boolean;
  /** Feed a {"sig":...} payload received from the other side. */
  feedSignal(sig: { type: RTCSdpType; sdp: string }): void;
  close(): void;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

export function createP2P(opts: {
  isOfferer: boolean;
  /** Ship my SDP blob to the other side (over the RT lane). */
  sendSignal: (sig: { type: RTCSdpType; sdp: string }) => void;
  onMessage: (text: string) => void;
  onOpen?: () => void;
  onClose?: () => void;
}): P2PHandle {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  let dc: RTCDataChannel | null = null;
  let opened = false;
  let closed = false;
  let appliedRemote = false;

  const wire = (ch: RTCDataChannel) => {
    dc = ch;
    ch.onopen = () => {
      opened = true;
      opts.onOpen?.();
    };
    ch.onclose = () => {
      if (opened) {
        opened = false;
        opts.onClose?.();
      }
    };
    ch.onerror = () => {
      if (opened) {
        opened = false;
        opts.onClose?.();
      }
    };
    ch.onmessage = (e) => opts.onMessage(String(e.data));
  };

  // Vanilla ICE: post the local description once gathering settles, so a
  // single signal frame carries every candidate inline.
  const shipLocalWhenGathered = () => {
    let shipped = false;
    const ship = () => {
      if (shipped || closed || !pc.localDescription) return;
      shipped = true;
      opts.sendSignal({ type: pc.localDescription.type, sdp: pc.localDescription.sdp });
    };
    if (pc.iceGatheringState === 'complete') {
      ship();
      return;
    }
    const cap = setTimeout(ship, 4000); // some networks never report complete
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(cap);
        ship();
      }
    };
  };

  if (opts.isOfferer) {
    wire(pc.createDataChannel('game', { ordered: false, maxRetransmits: 0 }));
    void pc
      .createOffer()
      .then((o) => pc.setLocalDescription(o))
      .then(shipLocalWhenGathered)
      .catch(() => {
        /* offer failed — stay on the fallback tiers */
      });
  } else {
    pc.ondatachannel = (e) => wire(e.channel);
  }

  pc.onconnectionstatechange = () => {
    if (
      (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') &&
      opened
    ) {
      opened = false;
      opts.onClose?.();
    }
  };

  return {
    open: () => opened,
    send: (text) => {
      if (!opened || !dc || dc.readyState !== 'open') return false;
      try {
        dc.send(text);
        return true;
      } catch {
        return false;
      }
    },
    feedSignal: (sig) => {
      if (closed || appliedRemote) return;
      // The offerer only consumes answers; the answerer only offers.
      if (opts.isOfferer ? sig.type !== 'answer' : sig.type !== 'offer') return;
      appliedRemote = true;
      void pc
        .setRemoteDescription({ type: sig.type, sdp: sig.sdp })
        .then(() => {
          if (!opts.isOfferer) {
            return pc
              .createAnswer()
              .then((a) => pc.setLocalDescription(a))
              .then(shipLocalWhenGathered);
          }
        })
        .catch(() => {
          appliedRemote = false; // let a re-sent signal retry
        });
    },
    close: () => {
      closed = true;
      opened = false;
      try {
        dc?.close();
      } catch { /* already closed */ }
      try {
        pc.close();
      } catch { /* already closed */ }
    },
  };
}
