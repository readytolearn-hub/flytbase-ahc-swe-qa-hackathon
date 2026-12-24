export type WhepState = 'connecting' | 'playing' | 'reconnecting';

const RETRY_MS = 1500;
const STALL_MS = 2500;

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

async function openSession(
  url: string,
  video: HTMLVideoElement,
  onPlaying: (pc: RTCPeerConnection) => void,
): Promise<RTCPeerConnection> {
  const pc = new RTCPeerConnection({ iceServers: [] });
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    video.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    void video.play().catch(() => undefined);
    onPlaying(pc);
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: pc.localDescription?.sdp ?? offer.sdp,
  });
  if (!res.ok) {
    pc.close();
    throw new Error(`WHEP ${res.status}`);
  }
  await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  return pc;
}

/**
 * Plays a WHEP stream and keeps it alive: any failure (path missing, peer
 * connection dropped, frames stalled) triggers a reconnect after a short pause,
 * forever, until the returned cleanup runs. That is what makes video faults
 * injected from the dashboard recover on their own.
 */
export function playWhep(url: string, video: HTMLVideoElement, onState: (s: WhepState) => void): () => void {
  let pc: RTCPeerConnection | null = null;
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  let lastProgress = Date.now();
  let first = true;

  const closePc = () => {
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = null;
    pc?.close();
    pc = null;
  };

  const scheduleRetry = () => {
    if (cancelled || retryTimer) return;
    closePc();
    onState('reconnecting');
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, RETRY_MS);
  };

  const watchStall = (targetPc: RTCPeerConnection) => {
    if (stallTimer) clearInterval(stallTimer);
    let lastFrames = -1;
    let hasHadProgress = false;
    let statsInFlight = false;
    lastProgress = Date.now();

    stallTimer = setInterval(() => {
      if (cancelled || statsInFlight || targetPc.connectionState === 'closed') return;
      statsInFlight = true;
      void targetPc
        .getStats()
        .then((stats) => {
          if (cancelled || targetPc.connectionState === 'closed') return;
          let framesDecoded: number | null = null;
          stats.forEach((stat) => {
            if (
              stat.type === 'inbound-rtp' &&
              ((stat as { kind?: string; mediaType?: string }).kind === 'video' ||
                (stat as { kind?: string; mediaType?: string }).mediaType === 'video')
            ) {
              const raw = (stat as { framesDecoded?: unknown }).framesDecoded;
              if (typeof raw === 'number' && Number.isFinite(raw)) {
                framesDecoded = raw;
              }
            }
          });

          if (framesDecoded !== null && framesDecoded > lastFrames) {
            lastFrames = framesDecoded;
            hasHadProgress = true;
            lastProgress = Date.now();
          } else if (hasHadProgress && Date.now() - lastProgress > STALL_MS) {
            scheduleRetry();
          }
        })
        .catch(() => {
          if (!cancelled && hasHadProgress && Date.now() - lastProgress > STALL_MS) {
            scheduleRetry();
          }
        })
        .finally(() => {
          statsInFlight = false;
        });
    }, 500);
  };

  const connect = async () => {
    if (cancelled) return;
    onState(first ? 'connecting' : 'reconnecting');
    first = false;
    try {
      const next = await openSession(url, video, (activePc) => {
        onState('playing');
        watchStall(activePc);
      });
      if (cancelled) {
        next.close();
        return;
      }
      pc = next;
      pc.onconnectionstatechange = () => {
        if (pc && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) scheduleRetry();
      };
    } catch {
      scheduleRetry();
    }
  };

  void connect();

  return () => {
    cancelled = true;
    if (retryTimer) clearTimeout(retryTimer);
    closePc();
    video.srcObject = null;
  };
}
