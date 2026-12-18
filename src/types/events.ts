export interface UsuarioPresente {
  uid: string;
  displayName: string;
  avatar: string;
}

export interface SalaUnidaPayload {
  roomId: string;
  roomName: string;
  onlineUsers: UsuarioPresente[];
}

export interface SalaActualizadaPayload {
  roomId: string;
  roomName: string;
}

export interface SalaErrorPayload {
  roomId?: string;
  code: string;
  message: string;
}

export interface MensajeNuevoPayload {
  id: string;
  roomId: string;
  senderUid: string;
  senderName: string;
  senderAvatar?: string | null;
  content: string;
  createdAt: string;
}

export interface AvatarUpdatedPayload {
  uid: string;
  avatar: string;
}

export interface AvatarUpdatePayload {
  avatar: string;
  uid?: string;
}

export interface PresenceUpdatePayload {
  roomId: string;
  uid: string;
  displayName: string;
  avatar: string;
  status: "online" | "offline";
}

export interface PresenceCountPayload {
  roomId: string;
  count: number;
}

export interface WebRTCSignalErrorPayload {
  roomId: string;
  targetId: string;
  code: "PEER_LEFT";
}

export interface EstadoDispositivos {
  cameraEnabled: boolean | null;
  microphoneEnabled: boolean | null;
}

export interface ParticipanteConexion extends EstadoDispositivos {
  socketId: string;
  uid: string;
  displayName: string;
  avatar: string;
}

/** Respuesta (acknowledgement) que el servidor entrega a quien emitió el evento. */
export type RespuestaAck =
  | { ok: true }
  | { ok: false; code: string; message: string };

export type AckCallback = (respuesta: RespuestaAck) => void;

export interface MediaStateCambio extends EstadoDispositivos {
  roomId: string;
  socketId: string;
  /** Autor del cambio, para anunciarlo con lector de pantalla (US-13 / US-15). */
  uid: string;
  displayName: string;
}

/** Quien está compartiendo su pantalla en una sala (US-14). */
export interface PresentadorPantalla {
  socketId: string;
  uid: string;
  displayName: string;
  avatar: string;
  startedAt: string;
}

/**
 * Motivo del último cambio de presentación:
 * - sync: estado inicial que recibe quien entra (también si llega tarde).
 * - started: alguien empezó a presentar.
 * - stopped: el presentador la detuvo (botón de la app o del navegador).
 * - lost: el cliente perdió la pista de pantalla (falla de captura o de transmisión).
 * - left / disconnected: el presentador salió de la sala o perdió la conexión.
 */
export type MotivoPantalla =
  | "sync"
  | "started"
  | "stopped"
  | "lost"
  | "left"
  | "disconnected";

export interface ScreenStatePayload {
  roomId: string;
  presenter: PresentadorPantalla | null;
  reason: MotivoPantalla;
}

export interface ClientToServerEvents {
  "screen:start": (payload: { roomId: string }, ack?: AckCallback) => void;
  "screen:stop": (
    payload: { roomId: string; reason?: "stopped" | "lost" },
    ack?: AckCallback,
  ) => void;
  "presence:watch": (
    payload: { roomIds: string[] },
    ack?: AckCallback,
  ) => void;
  "media:state": (
    payload: {
      roomId: string;
      cameraEnabled: boolean;
      microphoneEnabled: boolean;
    },
    ack?: AckCallback,
  ) => void;
  "webrtc:signal": (payload: {
    roomId: string;
    targetId: string;
    signal:
      | { type: "offer" | "answer"; sdp: string }
      | {
          type: "candidate";
          candidate: string;
          sdpMid?: string | null;
          sdpMLineIndex?: number | null;
          usernameFragment?: string | null;
        };
  }) => void;
  "room:join": (payload: { roomId: string }) => void;
  "room:leave": (payload: { roomId: string }) => void;
  "message:send": (payload: { roomId: string; content: string }) => void;
  "avatar:update": (
    payload: AvatarUpdatePayload,
    ack?: AckCallback,
  ) => void;
}

export interface ServerToClientEvents {
  "webrtc:ice-servers": (payload: {
    roomId: string;
    iceServers: import("../config/env").IceServerConfig[];
  }) => void;
  "webrtc:peers": (payload: {
    roomId: string;
    peers: ParticipanteConexion[];
  }) => void;
  "webrtc:peer-joined": (
    payload: { roomId: string } & ParticipanteConexion,
  ) => void;
  // ServerToClientEvents
  "media:state": (payload: MediaStateCambio) => void;
  "webrtc:peer-left": (payload: { roomId: string; socketId: string }) => void;
  "webrtc:signal": (payload: {
    roomId: string;
    fromId: string;
    signal: unknown;
  }) => void;
  "webrtc:signal-error": (payload: WebRTCSignalErrorPayload) => void;
  "room:joined": (payload: SalaUnidaPayload) => void;
  "room:updated": (payload: SalaActualizadaPayload) => void;
  "room:left": (payload: { roomId: string }) => void;
  "room:deleted": (payload: { roomId: string }) => void;
  "room:error": (payload: SalaErrorPayload) => void;
  "message:new": (payload: MensajeNuevoPayload) => void;
  "avatar:updated": (payload: AvatarUpdatedPayload) => void;
  "presence:update": (payload: PresenceUpdatePayload) => void;
  "presence:count": (payload: PresenceCountPayload) => void;
  "screen:state": (payload: ScreenStatePayload) => void;
}

export interface InterServerEvents {}
