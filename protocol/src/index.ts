export const ORG_ID = 'flytbase';

export type FlightStatus = 'standby' | 'taking_off' | 'in_flight' | 'landing';

export type DroneAttribute =
  | 'heartbeat'
  | 'global_position'
  | 'attitude'
  | 'battery'
  | 'flight_status'
  | 'alerts'
  | 'video';

export type DockAttribute = 'heartbeat' | 'dock';

export type TelemetryAttribute = DroneAttribute | DockAttribute;

export const DRONE_ATTRIBUTES: DroneAttribute[] = [
  'heartbeat',
  'global_position',
  'attitude',
  'battery',
  'flight_status',
  'alerts',
  'video',
];

export const DOCK_ATTRIBUTES: DockAttribute[] = ['heartbeat', 'dock'];

export function topic(orgId: string, deviceId: string, attribute: TelemetryAttribute): string {
  return `${orgId}/${deviceId}/telemetry/${attribute}`;
}

export interface ParsedTopic {
  orgId: string;
  deviceId: string;
  attribute: TelemetryAttribute;
}

export function parseTopic(t: string): ParsedTopic | null {
  const parts = t.split('/');
  if (parts.length !== 4 || parts[2] !== 'telemetry') return null;
  return { orgId: parts[0], deviceId: parts[1], attribute: parts[3] as TelemetryAttribute };
}

export interface HeartbeatPayload {
  connected: boolean;
  system_time: number;
  device_heartbeat_timestamp: number;
}

export interface GlobalPositionPayload {
  position: {
    latitude: number;
    longitude: number;
    height: number;
    elevation: number;
    gps_satellites: number;
  };
  speed: { horizontal: number; vertical: number };
  home_position: { latitude: number; longitude: number; distance: number };
  timestamp: number;
}

export interface AttitudePayload {
  roll: number;
  pitch: number;
  yaw: number;
}

export interface BatteryPayload {
  percent: number;
  voltage: number;
  temperature: number;
  remaining_flight_time: number;
}

export interface FlightStatusPayload {
  flight_status: FlightStatus;
  mode: 'auto' | 'manual';
  in_air: boolean;
  armed: boolean;
}

export interface AlertPayload {
  level: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  timestamp: number;
}

export interface VideoPayload {
  enabled: boolean;
  url: string | null;
}

export type DockStatus = 'closed' | 'opening' | 'open' | 'closing';

export interface DockPayload {
  status: DockStatus;
  dock_location: { latitude: number; longitude: number; altitude: number };
  weather: {
    temperature: number;
    humidity: number;
    rainfall: number;
    wind: { speed: number; direction: number };
  };
}

export type CommandType = 'takeoff' | 'land';

export interface Command {
  deviceId: string;
  type: CommandType;
}

export interface CommandAck {
  ok: boolean;
  error?: string;
}

export interface SimControl {
  action: 'start' | 'stop' | 'reset';
  speed?: number;
}

export interface VideoControl {
  action: 'start' | 'stop';
  deviceId?: string;
}

export interface DeviceInfo {
  id: string;
  type: 'drone' | 'dock';
  name: string;
  dockId?: string;
  droneId?: string;
}

export interface DroneSnapshot {
  id: string;
  status: FlightStatus;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
}

export interface SimSnapshot {
  running: boolean;
  speed: number;
  tick: number;
  drones: Record<string, DroneSnapshot>;
}

export const DEVICES_TOPIC = 'devices';

export interface AddDroneRequest {
  name?: string;
  latitude?: number;
  longitude?: number;
}

export interface PublishMessage {
  topic: string;
  payload: unknown;
}

export const CLIENT_EVENTS = {
  SUBSCRIBE: 'Subscribe',
  UNSUBSCRIBE: 'Unsubscribe',
  COMMAND: 'command',
} as const;

export const SIM_EVENTS = {
  PUBLISH: 'publish',
} as const;

export type FaultKind =
  | 'socket-kick'
  | 'socket-refuse'
  | 'socket-delay'
  | 'socket-drop'
  | 'sim-offline'
  | 'video-freeze'
  | 'video-stutter'
  | 'video-degrade'
  | 'video-flicker';

export const FAULT_KINDS: FaultKind[] = [
  'socket-kick',
  'socket-refuse',
  'socket-delay',
  'socket-drop',
  'sim-offline',
  'video-freeze',
  'video-stutter',
  'video-degrade',
  'video-flicker',
];

export interface FaultRequest {
  kind: FaultKind;
  /** Video faults only: one drone, or every drone when omitted. */
  deviceId?: string;
  /** How long the fault stays active. Omitted = until cleared (kick is instantaneous). */
  seconds?: number;
  /** socket-delay: milliseconds; socket-drop: percent 0..100; video-flicker: restart period in seconds. */
  value?: number;
}

export interface ActiveFault {
  kind: FaultKind;
  deviceId?: string;
  /** Epoch ms when it clears itself, or null when it stays until cleared. */
  until: number | null;
  value?: number;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export type IncidentStatus = 'active' | 'ended';

export type IncidentEventType =
  | 'create'
  | 'join'
  | 'leave'
  | 'location'
  | 'end'
  | 'chat_message'
  | 'pin';
// Planned (deferred): zone, chat_ack, offline queue/reconnect sync.

export interface ChatMessage {
  id: string;
  eventId: string;
  fromParticipantId: string;
  toParticipantId: string | null;
  toParticipantIds?: string[];
  text: string;
  timestamp: number;
  seq: number;
}

export interface MapPin {
  id: string;
  eventId: string;
  createdByParticipantId: string;
  label: string;
  location: LatLng;
  timestamp: number;
  seq: number;
}

export interface IncidentParticipant {
  participantId: string;
  displayName: string;
  isOwner: boolean;
  joinedAt: number;
  location: LatLng;
}

export interface Incident {
  incidentId: string;
  name: string;
  status: IncidentStatus;
  location: LatLng;
  ownerParticipantId: string;
  participants: IncidentParticipant[];
  messages?: ChatMessage[];
  pins?: MapPin[];
  timeline?: PublicIncidentEvent[];
  seq: number;
  createdAt: number;
  endedAt: number | null;
}

export interface IncidentEventBase {
  incidentId: string;
  seq: number;
  type: IncidentEventType;
  timestamp: number;
}

export type IncidentCreateEvent = IncidentEventBase & {
  type: 'create';
  payload: {
    name: string;
    location: LatLng;
    inviteTokenHash: string;
    ownerTokenHash?: string;
    owner: {
      participantId: string;
      sessionId: string;
      displayName: string;
      location: LatLng;
    };
  };
};

export type IncidentJoinEvent = IncidentEventBase & {
  type: 'join';
  payload: {
    participantId: string;
    sessionId: string;
    displayName: string;
    location: LatLng;
  };
};

export type IncidentLeaveEvent = IncidentEventBase & {
  type: 'leave';
  payload: {
    participantId: string;
  };
};

export type IncidentLocationEvent = IncidentEventBase & {
  type: 'location';
  payload: {
    participantId: string;
    location: LatLng;
  };
};

export type IncidentEndEvent = IncidentEventBase & {
  type: 'end';
  payload: {
    endedByParticipantId: string;
  };
};

export type IncidentChatMessageEvent = IncidentEventBase & {
  type: 'chat_message';
  payload: {
    id: string;
    eventId: string;
    fromParticipantId: string;
    toParticipantId: string | null;
    toParticipantIds?: string[];
    text: string;
  };
};

export type IncidentPinEvent = IncidentEventBase & {
  type: 'pin';
  payload: {
    id: string;
    eventId: string;
    createdByParticipantId: string;
    label: string;
    location: LatLng;
  };
};

export type IncidentEvent =
  | IncidentCreateEvent
  | IncidentJoinEvent
  | IncidentLeaveEvent
  | IncidentLocationEvent
  | IncidentEndEvent
  | IncidentChatMessageEvent
  | IncidentPinEvent;

export type PublicIncidentEvent =
  | (IncidentEventBase & {
      type: 'create';
      payload: {
        name: string;
        location: LatLng;
        owner: {
          participantId: string;
          displayName: string;
          location: LatLng;
        };
      };
    })
  | (IncidentEventBase & {
      type: 'join';
      payload: {
        participantId: string;
        displayName: string;
        location: LatLng;
      };
    })
  | IncidentLeaveEvent
  | IncidentLocationEvent
  | IncidentEndEvent
  | IncidentChatMessageEvent
  | IncidentPinEvent;

export interface CreateIncidentRequest {
  name: string;
  displayName?: string;
  sessionId: string;
  location?: LatLng;
}

export interface CreateIncidentResponse {
  incident: Incident;
  inviteToken: string;
  ownerToken: string;
  participantId: string;
  inviteLink: string;
}

export interface EndedIncidentSummary {
  incidentId: string;
  status: 'ended';
  endedAt: number | null;
}

export interface JoinIncidentRequest {
  token: string;
  displayName: string;
  sessionId: string;
}

export interface JoinIncidentResponse {
  incident: Incident;
  participant: IncidentParticipant;
}

export interface LeaveIncidentRequest {
  token: string;
  participantId?: string;
  sessionId?: string;
}

export interface UpdateLocationRequest {
  token: string;
  participantId?: string;
  sessionId?: string;
  location: LatLng;
}

export interface EndIncidentRequest {
  token?: string;
  ownerToken?: string;
  participantId?: string;
  sessionId?: string;
}

export const INCIDENT_SOCKET_EVENTS = {
  SUBSCRIBE: 'incident:subscribe',
  UNSUBSCRIBE: 'incident:unsubscribe',
  EVENT: 'incident:event',
} as const;
