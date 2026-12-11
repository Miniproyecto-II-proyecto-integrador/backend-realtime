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

export interface PresenceUpdatePayload {
  roomId: string;
  uid: string;
  displayName: string;
  avatar: string;
  status: "online" | "offline";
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

export interface ClientToServerEvents {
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
  "room:joined": (payload: SalaUnidaPayload) => void;
  "room:updated": (payload: SalaActualizadaPayload) => void;
  "room:left": (payload: { roomId: string }) => void;
  "room:deleted": (payload: { roomId: string }) => void;
  "room:error": (payload: SalaErrorPayload) => void;
  "message:new": (payload: MensajeNuevoPayload) => void;
  "presence:update": (payload: PresenceUpdatePayload) => void;
}

export interface InterServerEvents {}
