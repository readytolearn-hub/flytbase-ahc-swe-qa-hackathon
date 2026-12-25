import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { CLIENT_EVENTS, INCIDENT_SOCKET_EVENTS, SIM_EVENTS } from '@cockpit/protocol';
import type { Command, CommandAck, PublicIncidentEvent, PublishMessage } from '@cockpit/protocol';
import type { RetainedStore } from './retained.js';
import type { FaultController } from '../control/faults.js';

export interface SocketDeps {
  simSharedSecret: string;
  corsOrigin: string[];
  retained: RetainedStore;
  onCommand: (cmd: Command) => Promise<CommandAck>;
  onSimStatus: (connected: boolean) => void;
  /** Set after construction so the controller can kick sockets through the hub. */
  faults?: () => FaultController | undefined;
  verifyIncidentAccess?: (incidentId: string, token: unknown) => boolean;
  resolveIncidentParticipant?: (incidentId: string, sessionId: unknown) => string | null;
}

export interface SocketHub {
  io: Server;
  publish: (msg: PublishMessage) => void;
  kickClients: () => void;
  kickSimulator: () => void;
  broadcastIncidentEvent: (incidentId: string, event: PublicIncidentEvent) => void;
  emitIncidentEventToParticipants: (
    incidentId: string,
    participantIds: string[],
    event: PublicIncidentEvent,
  ) => void;
  closeIncidentRoom: (incidentId: string) => void;
}

export function incidentRoom(incidentId: string): string {
  return `incident:${incidentId}`;
}

export function incidentParticipantRoom(incidentId: string, participantId: string): string {
  return `incident:${incidentId}:p:${participantId}`;
}

export function attachSocket(httpServer: HttpServer, deps: SocketDeps): SocketHub {
  const origin = deps.corsOrigin.includes('*') ? '*' : deps.corsOrigin;
  const io = new Server(httpServer, { cors: { origin } });

  const faults = () => deps.faults?.();

  const publish = (msg: PublishMessage) => {
    const f = faults();
    if (f?.shouldDrop(msg.topic)) return;
    if (!msg.topic.endsWith('/alerts')) deps.retained.set(msg.topic, msg.payload);
    const emit = () => io.of('/').to(msg.topic).emit(msg.topic, msg.payload);
    const delay = f?.delayFor() ?? 0;
    if (delay > 0) setTimeout(emit, delay);
    else emit();
  };

  io.of('/').use((_socket, next) => {
    if (faults()?.socketRefused()) return next(new Error('unavailable'));
    next();
  });

  io.of('/').on('connection', (socket) => {
    socket.on(CLIENT_EVENTS.SUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic !== 'string') return;
      socket.join(topic);
      const last = deps.retained.get(topic);
      if (last !== undefined) socket.emit(topic, last);
    });

    socket.on(CLIENT_EVENTS.UNSUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic === 'string') socket.leave(topic);
    });

    socket.on(CLIENT_EVENTS.COMMAND, async (cmd: Command, ack?: (a: CommandAck) => void) => {
      const reply = (a: CommandAck) => ack?.(a);
      if (!cmd || typeof cmd.deviceId !== 'string' || typeof cmd.type !== 'string') {
        return reply({ ok: false, error: 'invalid command' });
      }
      reply(await deps.onCommand(cmd));
    });

    socket.on(
      INCIDENT_SOCKET_EVENTS.SUBSCRIBE,
      (
        payload: { incidentId?: unknown; token?: unknown; sessionId?: unknown } | undefined,
        ack?: (res: { ok: boolean; error?: string }) => void,
      ) => {
        const incidentId = payload?.incidentId;
        if (typeof incidentId !== 'string' || !deps.verifyIncidentAccess?.(incidentId, payload?.token)) {
          ack?.({ ok: false, error: 'unauthorized' });
          return;
        }
        socket.join(incidentRoom(incidentId));
        const participantId = deps.resolveIncidentParticipant?.(incidentId, payload?.sessionId);
        if (participantId) {
          socket.join(incidentParticipantRoom(incidentId, participantId));
        }
        ack?.({ ok: true });
      },
    );

    socket.on(
      INCIDENT_SOCKET_EVENTS.UNSUBSCRIBE,
      (payload: { incidentId?: unknown } | undefined) => {
        if (typeof payload?.incidentId === 'string') {
          const prefix = `${incidentRoom(payload.incidentId)}:p:`;
          socket.leave(incidentRoom(payload.incidentId));
          for (const r of socket.rooms) {
            if (r.startsWith(prefix)) socket.leave(r);
          }
        }
      },
    );
  });

  const sim = io.of('/sim');
  sim.use((socket, next) => {
    if (socket.handshake.auth?.secret !== deps.simSharedSecret) return next(new Error('unauthorized'));
    if (faults()?.simRefused()) return next(new Error('unavailable'));
    next();
  });
  sim.on('connection', (socket) => {
    deps.onSimStatus(true);
    socket.on(SIM_EVENTS.PUBLISH, (msg: PublishMessage) => {
      if (msg && typeof msg.topic === 'string') publish(msg);
    });
    socket.on('disconnect', () => deps.onSimStatus(sim.sockets.size > 0));
  });

  return {
    io,
    publish,
    kickClients: () => io.of('/').disconnectSockets(true),
    kickSimulator: () => sim.disconnectSockets(true),
    broadcastIncidentEvent: (incidentId: string, event: PublicIncidentEvent) => {
      io.of('/').to(incidentRoom(incidentId)).emit(INCIDENT_SOCKET_EVENTS.EVENT, event);
    },
    emitIncidentEventToParticipants: (
      incidentId: string,
      participantIds: string[],
      event: PublicIncidentEvent,
    ) => {
      const rooms = [...new Set(participantIds)].map((pid) =>
        incidentParticipantRoom(incidentId, pid),
      );
      if (rooms.length === 0) return;
      io.of('/').to(rooms).emit(INCIDENT_SOCKET_EVENTS.EVENT, event);
    },
    closeIncidentRoom: (incidentId: string) => {
      const room = incidentRoom(incidentId);
      const prefix = `${room}:p:`;
      io.of('/').in(room).socketsLeave(room);
      for (const r of [...io.of('/').adapter.rooms.keys()]) {
        if (r.startsWith(prefix)) io.of('/').in(r).socketsLeave(r);
      }
    },
  };
}
