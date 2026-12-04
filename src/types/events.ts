export interface UsuarioPresente {
  uid: string;
  displayName: string;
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
  content: string;
  createdAt: string;
}

export interface PresenceUpdatePayload {
  roomId: string;
  uid: string;
  displayName: string;
  status: "online" | "offline";
}

export interface ClientToServerEvents {
  "webrtc:signal": (payload: { roomId: string; targetId: string; signal: { type: "offer" | "answer"; sdp: string } | { type: "candidate"; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string | null } }) => void;
  "room:join": (payload: { roomId: string }) => void;
  "room:leave": (payload: { roomId: string }) => void;
  "message:send": (payload: { roomId: string; content: string }) => void;
}

export interface ServerToClientEvents {
  "webrtc:ice-servers": (payload: { roomId: string; iceServers: import("../config/env").IceServerConfig[] }) => void;
  "webrtc:peers": (payload: { roomId: string; peers: { socketId: string; uid: string; displayName: string }[] }) => void;
  "webrtc:peer-joined": (payload: { roomId: string; socketId: string; uid: string; displayName: string }) => void;
  "webrtc:peer-left": (payload: { roomId: string; socketId: string }) => void;
  "webrtc:signal": (payload: { roomId: string; fromId: string; signal: unknown }) => void;
  "room:joined": (payload: SalaUnidaPayload) => void;
  "room:updated": (payload: SalaActualizadaPayload) => void;
  "room:left": (payload: { roomId: string }) => void;
  "room:deleted": (payload: { roomId: string }) => void;
  "room:error": (payload: SalaErrorPayload) => void;
  "message:new": (payload: MensajeNuevoPayload) => void;
  "presence:update": (payload: PresenceUpdatePayload) => void;
}

export interface InterServerEvents {}
