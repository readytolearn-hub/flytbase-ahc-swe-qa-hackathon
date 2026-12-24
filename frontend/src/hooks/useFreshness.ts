import { useEffect, useState } from 'react';
import { config } from '../config';
import { socketClient, type SocketStatus } from '../socket/socket-client';
import { computeFreshness, type FreshnessState } from '../utils/freshness';

const FRESHNESS_TICK_MS = 500;

export function useFreshness(): {
  now: number;
  socketConnected: boolean;
  getFreshness: (lastMessageTimestamp: number | null) => FreshnessState;
} {
  const [status, setStatus] = useState<SocketStatus>(socketClient.status);
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    setStatus(socketClient.status);
    const unsubscribe = socketClient.onStatus(setStatus);
    const timer = setInterval(() => setNow(Date.now()), FRESHNESS_TICK_MS);
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, []);

  const socketConnected = status === 'connected';
  return {
    now,
    socketConnected,
    getFreshness: (lastMessageTimestamp) =>
      computeFreshness({
        lastMessageTimestamp,
        socketConnected,
        now,
        bugStaleAsLive: config.bugStaleAsLive,
      }),
  };
}
