import { Server, Socket } from "socket.io";
import {
  crearMiddlewareSocketAuth,
  verificarSesionSocket,
} from "../middlewares/socketAuth";
import { PresenceTracker } from "../services/presence.service";
import { ScreenShareTracker } from "../services/screen-share.service";
import { SalaVigilada, VigilanciaSalas } from "../services/room-watch.service";
import {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  AckCallback,
  MotivoPantalla,
} from "../types/events";
import {
  EliminacionCuentaEnCursoError,
  PerfilEmisorNoEncontradoError,
  SalaNoEncontradaError,
} from "../types/domainErrors";
import { MensajePersistido } from "../types/message";
import { ObservarSala } from "../types/room";
import { IceServerConfig } from "../config/env";

const MAX_ROOM_ID_LENGTH = 128;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_ADMISIONES_PENDIENTES = 8;
const MAX_ENVIOS_PENDIENTES = 8;
const PLAZO_ADMISION_MS = 5_000;
const MAX_PANTALLAS_PENDIENTES = 4;
const MAX_SALAS_OBSERVADAS = 100;

interface AdmisionPendiente {
  signal: AbortSignal;
  cancelada: Promise<undefined>;
  verificandoAuth: boolean;
  enAdaptador: boolean;
  sala?: SalaVigilada;
  liberarSala?: () => void;
  cancelar(): void;
}

export interface RealtimeDependencies {
  iceServers?: IceServerConfig[];
  getProfile: (
    uid: string,
  ) => Promise<{ username: string; avatar: string } | null>;
  getAvatar: (uid: string) => Promise<string | null>;
  verifyIdToken: (token: string) => Promise<{ uid: string; name?: string }>;
  getRoom: (
    roomId: string,
  ) => Promise<{ id: string; nombre: string; ownerUid: string } | null>;
  watchRoom: ObservarSala;
  saveMessage: (input: {
    roomId: string;
    senderUid: string;
    senderName: string;
    content: string;
  }) => Promise<MensajePersistido>;
}

type RealtimeServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents
>;
type RealtimeSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents
>;

function leerObjeto(valor: unknown): Record<string, unknown> | null {
  return typeof valor === "object" && valor !== null
    ? (valor as Record<string, unknown>)
    : null;
}

function leerRoomId(payload: unknown): string | null {
  const roomId = leerObjeto(payload)?.roomId;
  if (typeof roomId !== "string") return null;
  const normalizado = roomId.trim();
  if (
    normalizado.length === 0 ||
    normalizado.length > MAX_ROOM_ID_LENGTH ||
    normalizado === "." ||
    normalizado === ".." ||
    /^__[\s\S]*__$/.test(normalizado) ||
    /[/\u0000-\u001f\u007f]/.test(normalizado)
  ) {
    return null;
  }
  return normalizado;
}

/** Socket.IO reserva un canal privado que se llama igual que el socket. */
function canalSala(roomId: string): string {
  return `study-room:${roomId}`;
}

function canalObservadoresPresencia(roomId: string): string {
  return `study-room-presence:${roomId}`;
}

function emitirConteoPresencia(
  io: RealtimeServer,
  presence: PresenceTracker,
  roomId: string,
): void {
  io.to(canalObservadoresPresencia(roomId)).emit("presence:count", {
    roomId,
    count: presence.usuariosEnSala(roomId).length,
  });
}

function emitirError(
  socket: RealtimeSocket,
  code: string,
  message: string,
  roomId?: string,
): void {
  socket.emit("room:error", { code, message, ...(roomId ? { roomId } : {}) });
}

/** Responde al ack si el cliente lo envió; Socket.IO solo entrega funciones como ack. */
function responderAck(
  ack: unknown,
  respuesta: Parameters<AckCallback>[0],
): void {
  if (typeof ack === "function") (ack as AckCallback)(respuesta);
}

/** Emite `room:error` y además responde el ack con el mismo código. */
function rechazar(
  socket: RealtimeSocket,
  ack: unknown,
  code: string,
  message: string,
  roomId?: string,
): void {
  emitirError(socket, code, message, roomId);
  responderAck(ack, { ok: false, code, message });
}

/** Difunde a toda la sala quién presenta ahora (o `null`) y por qué cambió. */
function emitirEstadoPantalla(
  io: RealtimeServer,
  pantallas: ScreenShareTracker,
  roomId: string,
  reason: MotivoPantalla,
): void {
  io.to(canalSala(roomId)).emit("screen:state", {
    roomId,
    presenter: pantallas.obtener(roomId),
    reason,
  });
}

function notificarPeerNoDisponible(
  socket: RealtimeSocket,
  roomId: string,
  targetId: string,
): void {
  socket.emit("webrtc:peer-left", { roomId, socketId: targetId });
  socket.emit("webrtc:signal-error", {
    roomId,
    targetId,
    code: "PEER_LEFT",
  });
}

async function verificarSesionActual(
  socket: RealtimeSocket,
  verificarToken: RealtimeDependencies["verifyIdToken"],
): Promise<void> {
  const usuario = await verificarSesionSocket(
    socket.handshake.auth?.token,
    verificarToken,
  );
  if (usuario.uid !== socket.data.uid) throw new Error("INVALID_TOKEN");
}

function emitirErrorSesion(
  socket: RealtimeSocket,
  roomId: string,
  error: unknown,
): void {
  const code = error instanceof Error ? error.message : "AUTH_UNAVAILABLE";
  const message =
    code === "AUTH_UNAVAILABLE"
      ? "No se pudo verificar tu sesión. Intenta de nuevo."
      : "Tu sesión no es válida. Vuelve a conectarte con un token vigente.";
  emitirError(socket, code, message, roomId);
}

async function ingresarSala(
  socket: RealtimeSocket,
  io: RealtimeServer,
  roomId: string,
  dependencies: RealtimeDependencies,
  presence: PresenceTracker,
  vigilancia: VigilanciaSalas,
  admision: AdmisionPendiente,
  pantallas: ScreenShareTracker,
): Promise<void> {
  try {
    await verificarSesionActual(socket, dependencies.verifyIdToken);
    if (admision.signal.aborted || !socket.connected) return;
  } catch (error) {
    if (admision.signal.aborted) return;
    emitirErrorSesion(socket, roomId, error);
    return;
  } finally {
    admision.verificandoAuth = false;
  }

  const { sala, liberar } = vigilancia.retener(roomId);
  admision.sala = sala;
  admision.liberarSala = liberar;
  try {
    let room: Awaited<ReturnType<RealtimeDependencies["getRoom"]>> | undefined;
    try {
      room = sala.cerrada
        ? null
        : await Promise.race([
            dependencies.getRoom(roomId),
            admision.cancelada,
          ]);
    } catch (error) {
      if (admision.signal.aborted) return;
      if (sala.cerrada) {
        emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
        return;
      }
      console.error("[Socket.IO] error consultando sala:", error);
      emitirError(
        socket,
        "ROOM_LOOKUP_FAILED",
        "No se pudo verificar la sala.",
        roomId,
      );
      return;
    }
    if (admision.signal.aborted) return;
    if (!room) vigilancia.cerrar(roomId, sala);
    if (!room || sala.cerrada) {
      emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
      return;
    }

    if (!socket.connected) return;
    if (presence.tieneConexion(roomId, socket.id, socket.data.uid)) {
      socket.emit("webrtc:ice-servers", {
        roomId,
        iceServers: dependencies.iceServers ?? [],
      });
      socket.emit("webrtc:peers", {
        roomId,
        peers: presence
          .conexionesEnSala(roomId)
          .filter((peer) => peer.socketId !== socket.id),
      });
      socket.emit("screen:state", {
        roomId,
        presenter: pantallas.obtener(roomId),
        reason: "sync",
      });
      socket.emit("room:joined", {
        roomId,
        roomName: room.nombre,
        onlineUsers: presence.usuariosEnSala(roomId),
      });
      return;
    }

    const perfil = await Promise.race([
      dependencies.getProfile(socket.data.uid),
      admision.cancelada,
    ]);
    if (admision.signal.aborted || !socket.connected) return;
    if (!perfil) {
      emitirError(
        socket,
        "ACCOUNT_NOT_AVAILABLE",
        "No se encontró el perfil de Study Room.",
        roomId,
      );
      return;
    }
    if (sala.cerrada) {
      emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
      return;
    }
    admision.enAdaptador = true;
    const canal = canalSala(roomId);
    await socket.join(canal);
    if (!socket.connected || admision.signal.aborted || sala.cerrada) {
      await socket.leave(canal);
      if (socket.connected && !admision.signal.aborted) {
        emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
      }
      return;
    }
    const identity = {
      uid: socket.data.uid,
      displayName: perfil.username,
      avatar: perfil.avatar,
    };
    const becameOnline = presence.agregar(roomId, socket.id, identity);
    socket.emit("webrtc:ice-servers", {
      roomId,
      iceServers: dependencies.iceServers ?? [],
    });
    socket.emit("webrtc:peers", {
      roomId,
      peers: presence
        .conexionesEnSala(roomId)
        .filter((peer) => peer.socketId !== socket.id),
    });
    socket.emit("screen:state", {
      roomId,
      presenter: pantallas.obtener(roomId),
      reason: "sync",
    });
    socket.to(canal).emit("webrtc:peer-joined", {
      roomId,
      socketId: socket.id,
      ...identity,
      cameraEnabled: null,
      microphoneEnabled: null,
    });
    socket.emit("room:joined", {
      roomId,
      roomName: room.nombre,
      onlineUsers: presence.usuariosEnSala(roomId),
    });
    if (becameOnline) {
      socket.to(canal).emit("presence:update", {
        roomId,
        ...identity,
        status: "online",
      });
      emitirConteoPresencia(io, presence, roomId);
    }
  } catch (error) {
    if (admision.signal.aborted) return;
    if (sala.cerrada) {
      emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
      return;
    }
    console.error("[Socket.IO] error ingresando a sala:", error);
    emitirError(
      socket,
      "ROOM_JOIN_FAILED",
      "No se pudo ingresar a la sala.",
      roomId,
    );
  }
}

async function salirSala(
  socket: RealtimeSocket,
  payload: unknown,
  presence: PresenceTracker,
  io: RealtimeServer,
  vigilancia: VigilanciaSalas,
  pantallas: ScreenShareTracker,
): Promise<void> {
  const roomId = leerRoomId(payload);
  if (!roomId) {
    emitirError(socket, "INVALID_ROOM_ID", "El ID de sala no es válido.");
    return;
  }
  const sala = vigilancia.obtener(roomId);
  if (!sala || !presence.tieneConexion(roomId, socket.id, socket.data.uid)) {
    emitirError(
      socket,
      "NOT_IN_ROOM",
      "Este socket no pertenece a la sala.",
      roomId,
    );
    return;
  }

  try {
    await socket.leave(canalSala(roomId));
  } catch (error) {
    if (sala.cerrada) return;
    console.error("[Socket.IO] error saliendo de sala:", error);
    emitirError(
      socket,
      "ROOM_LEAVE_FAILED",
      "No se pudo salir de la sala.",
      roomId,
    );
    return;
  }

  const salida = presence.quitar(roomId, socket.id);
  if (salida)
    io.to(canalSala(roomId)).emit("webrtc:peer-left", {
      roomId,
      socketId: socket.id,
    });
  // Si quien sale estaba presentando, la sala deja de ver su pantalla.
  if (pantallas.detener(roomId, socket.id))
    emitirEstadoPantalla(io, pantallas, roomId, "left");
  vigilancia.liberarSiVacia(roomId);
  socket.emit("room:left", { roomId });
  if (salida?.quedoOffline) {
    io.to(canalSala(roomId)).emit("presence:update", {
      roomId,
      ...salida.usuario,
      status: "offline",
    });
    emitirConteoPresencia(io, presence, roomId);
  }
}

async function enviarMensaje(
  socket: RealtimeSocket,
  payload: unknown,
  dependencies: RealtimeDependencies,
  presence: PresenceTracker,
  io: RealtimeServer,
  vigilancia: VigilanciaSalas,
): Promise<void> {
  const data = leerObjeto(payload);
  const roomId = leerRoomId(data);
  if (!roomId) {
    emitirError(socket, "INVALID_ROOM_ID", "El ID de sala no es válido.");
    return;
  }
  const sala = vigilancia.obtener(roomId);
  const membresia = presence.obtenerMembresia(
    roomId,
    socket.id,
    socket.data.uid,
  );
  if (!sala || !membresia) {
    emitirError(
      socket,
      "NOT_IN_ROOM",
      "Debes ingresar a la sala antes de enviar mensajes.",
      roomId,
    );
    return;
  }

  const content = typeof data?.content === "string" ? data.content.trim() : "";
  if (content.length === 0 || content.length > MAX_MESSAGE_LENGTH) {
    emitirError(
      socket,
      "INVALID_CONTENT",
      `El mensaje debe tener entre 1 y ${MAX_MESSAGE_LENGTH} caracteres.`,
      roomId,
    );
    return;
  }

  try {
    await verificarSesionActual(socket, dependencies.verifyIdToken);
  } catch (error) {
    if (
      socket.connected &&
      presence.obtenerMembresia(roomId, socket.id, socket.data.uid) ===
        membresia
    ) {
      emitirErrorSesion(socket, roomId, error);
    }
    return;
  }

  if (!socket.connected) return;
  if (sala.cerrada) {
    emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
    return;
  }
  const membresiaActual = presence.obtenerMembresia(
    roomId,
    socket.id,
    socket.data.uid,
  );
  if (!membresiaActual) {
    emitirError(
      socket,
      "NOT_IN_ROOM",
      "Debes ingresar a la sala antes de enviar mensajes.",
      roomId,
    );
    return;
  }
  // Un reingreso del mismo socket no autoriza el envío anterior.
  if (membresiaActual !== membresia) return;

  const { liberar } = vigilancia.retener(roomId);
  try {
    const message = await dependencies.saveMessage({
      roomId,
      senderUid: socket.data.uid,
      senderName: socket.data.displayName?.trim() || "Usuario",
      content,
    });
    if (!sala.cerrada) io.to(canalSala(roomId)).emit("message:new", message);
  } catch (error) {
    if (sala.cerrada) return;
    if (error instanceof SalaNoEncontradaError) {
      vigilancia.cerrar(roomId, sala);
      emitirError(socket, "ROOM_NOT_FOUND", error.message, roomId);
      return;
    }
    if (error instanceof EliminacionCuentaEnCursoError) {
      emitirError(
        socket,
        "ACCOUNT_DELETION_IN_PROGRESS",
        error.message,
        roomId,
      );
      return;
    }
    if (error instanceof PerfilEmisorNoEncontradoError) {
      emitirError(socket, "ACCOUNT_NOT_AVAILABLE", error.message, roomId);
      return;
    }
    console.error("[Socket.IO] no se pudo persistir el mensaje:", error);
    emitirError(
      socket,
      "MESSAGE_PERSISTENCE_FAILED",
      "No se pudo guardar el mensaje.",
      roomId,
    );
  } finally {
    liberar();
  }
}

export function configurarSockets(
  io: RealtimeServer,
  dependencies: RealtimeDependencies,
  presence: PresenceTracker,
  pantallas: ScreenShareTracker = new ScreenShareTracker(),
): void {
  const salasObservadasPorSocket = new Map<string, Set<string>>();
  const vigilancia = new VigilanciaSalas(
    dependencies.watchRoom,
    (roomId) => presence.tieneUsuarios(roomId),
    (roomId) => {
      const canal = canalSala(roomId);
      pantallas.quitarSala(roomId);
      const sockets = presence.quitarSala(roomId);
      io.to(canalObservadoresPresencia(roomId)).emit("presence:count", {
        roomId,
        count: 0,
      });
      io.in(canalObservadoresPresencia(roomId)).socketsLeave(
        canalObservadoresPresencia(roomId),
      );
      for (const [socketId, salas] of salasObservadasPorSocket) {
        salas.delete(roomId);
        if (salas.size === 0) salasObservadasPorSocket.delete(socketId);
      }
      for (const socketId of sockets) {
        const socket = io.sockets.sockets.get(socketId);
        if (socket?.rooms.has(canal)) socket.emit("room:deleted", { roomId });
      }
      io.in(canal).socketsLeave(canal);
    },
    (roomId, roomName) => {
      io.to(canalSala(roomId)).emit("room:updated", { roomId, roomName });
    },
  );
  io.use(crearMiddlewareSocketAuth(dependencies.verifyIdToken));

  io.on("connection", (socket) => {
    const pendientes = new Map<string, AdmisionPendiente>();
    let enviosPendientes = 0;
    let senalesPendientes = 0;
    let estadosPendientes = 0;
    let pantallasPendientes = 0;
    const versionesEstado = new Map<string, number>();
    socket.on("presence:watch", async (payload, ack) => {
      const roomIds = leerObjeto(payload)?.roomIds;
      if (!Array.isArray(roomIds) || roomIds.length > MAX_SALAS_OBSERVADAS) {
        responderAck(ack, {
          ok: false,
          code: "INVALID_ROOM_IDS",
          message: "La lista de salas para observar no es válida.",
        });
        return;
      }
      const normalizadas = roomIds.map((roomId) =>
        leerRoomId({ roomId }),
      );
      if (normalizadas.some((roomId) => roomId === null)) {
        responderAck(ack, {
          ok: false,
          code: "INVALID_ROOM_IDS",
          message: "La lista de salas para observar no es válida.",
        });
        return;
      }
      const salasSolicitadas = new Set(
        normalizadas.filter((roomId): roomId is string => roomId !== null),
      );

      try {
        await verificarSesionActual(socket, dependencies.verifyIdToken);
      } catch (error) {
        const code =
          error instanceof Error ? error.message : "AUTH_UNAVAILABLE";
        responderAck(ack, {
          ok: false,
          code,
          message:
            code === "AUTH_UNAVAILABLE"
              ? "No se pudo verificar tu sesión."
              : "Tu sesión no es válida.",
        });
        return;
      }
      if (!socket.connected) return;

      try {
        for (const roomId of salasSolicitadas) {
          const room = await dependencies.getRoom(roomId);
          if (!room || room.ownerUid !== socket.data.uid) {
            responderAck(ack, {
              ok: false,
              code: "ROOM_NOT_FOUND",
              message: "No se encontró una sala propia para observar.",
            });
            return;
          }
        }
      } catch (error) {
        console.error("[Socket.IO] no se pudo validar salas observadas:", error);
        responderAck(ack, {
          ok: false,
          code: "PRESENCE_UNAVAILABLE",
          message: "No se pudo consultar la presencia de las salas.",
        });
        return;
      }
      if (!socket.connected) return;

      const anteriores = salasObservadasPorSocket.get(socket.id) ?? new Set();
      const agregadas = [...salasSolicitadas].filter(
        (roomId) => !anteriores.has(roomId),
      );
      try {
        await Promise.all(
          agregadas.map((roomId) =>
            socket.join(canalObservadoresPresencia(roomId)),
          ),
        );
      } catch (error) {
        await Promise.all(
          agregadas.map((roomId) =>
            socket.leave(canalObservadoresPresencia(roomId)),
          ),
        );
        console.error("[Socket.IO] no se pudieron observar salas:", error);
        responderAck(ack, {
          ok: false,
          code: "PRESENCE_UNAVAILABLE",
          message: "No se pudo suscribir a los cambios de presencia.",
        });
        return;
      }

      await Promise.all(
        [...anteriores]
          .filter((roomId) => !salasSolicitadas.has(roomId))
          .map((roomId) =>
            socket.leave(canalObservadoresPresencia(roomId)),
          ),
      );
      if (salasSolicitadas.size > 0) {
        salasObservadasPorSocket.set(socket.id, salasSolicitadas);
      } else {
        salasObservadasPorSocket.delete(socket.id);
      }

      for (const roomId of salasSolicitadas) {
        socket.emit("presence:count", {
          roomId,
          count: presence.usuariosEnSala(roomId).length,
        });
      }
      responderAck(ack, { ok: true });
    });
    socket.on("room:join", (payload) => {
      const roomId = leerRoomId(payload);
      if (!roomId) {
        emitirError(socket, "INVALID_ROOM_ID", "El ID de sala no es válido.");
        return;
      }
      const anterior = pendientes.get(roomId);
      if (anterior && !anterior.signal.aborted) return;
      if (anterior || pendientes.size >= MAX_ADMISIONES_PENDIENTES) {
        emitirError(
          socket,
          "TOO_MANY_PENDING_JOINS",
          "Espera a que terminen tus ingresos pendientes.",
          roomId,
        );
        return;
      }

      const control = new AbortController();
      const cancelada = new Promise<undefined>((resolve) => {
        control.signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
      });
      let plazo: NodeJS.Timeout | undefined;
      const finalizar = () => {
        clearTimeout(plazo);
        plazo = undefined;
        admision.liberarSala?.();
        admision.liberarSala = undefined;
        // El plazo cancela el ingreso, pero Auth o el adaptador pueden seguir trabajando.
        if (
          !admision.verificandoAuth &&
          !admision.enAdaptador &&
          pendientes.get(roomId) === admision
        ) {
          pendientes.delete(roomId);
        }
      };
      const admision: AdmisionPendiente = {
        signal: control.signal,
        cancelada,
        verificandoAuth: true,
        enAdaptador: false,
        cancelar() {
          control.abort();
          finalizar();
        },
      };
      plazo = setTimeout(() => {
        admision.cancelar();
        if (admision.sala?.cerrada) {
          emitirError(socket, "ROOM_NOT_FOUND", "La sala no existe.", roomId);
        } else {
          emitirError(
            socket,
            "ROOM_JOIN_TIMEOUT",
            "Se agotó el tiempo para ingresar a la sala.",
            roomId,
          );
        }
      }, PLAZO_ADMISION_MS);
      pendientes.set(roomId, admision);
      void ingresarSala(
        socket,
        io,
        roomId,
        dependencies,
        presence,
        vigilancia,
        admision,
        pantallas,
      ).finally(() => {
        // Si el adaptador seguía uniendo el socket al vencer el plazo, el
        // intento retiene su turno hasta que pueda revertir esa membresía.
        admision.enAdaptador = false;
        finalizar();
      });
    });
    socket.on("room:leave", (payload) => {
      const roomId = leerRoomId(payload);
      if (roomId) versionesEstado.delete(roomId);
      void salirSala(socket, payload, presence, io, vigilancia, pantallas);
    });
    socket.on("avatar:update", async (payload, ack) => {
      const data = leerObjeto(payload);
      if (
        typeof data?.avatar !== "string" ||
        data.avatar.length === 0 ||
        data.avatar.length > 2048
      ) {
        responderAck(ack, {
          ok: false,
          code: "INVALID_AVATAR",
          message: "El avatar no es válido.",
        });
        return;
      }
      if (data.uid !== undefined && data.uid !== socket.data.uid) {
        responderAck(ack, {
          ok: false,
          code: "UID_MISMATCH",
          message: "No puedes actualizar el avatar de otro usuario.",
        });
        return;
      }

      try {
        await verificarSesionActual(socket, dependencies.verifyIdToken);
      } catch (error) {
        const code = error instanceof Error ? error.message : "AUTH_UNAVAILABLE";
        responderAck(ack, {
          ok: false,
          code,
          message:
            code === "AUTH_UNAVAILABLE"
              ? "No se pudo verificar tu sesión."
              : "Tu sesión no es válida.",
        });
        return;
      }
      if (!socket.connected) return;

      let avatarPersistido: string | null;
      try {
        avatarPersistido = await dependencies.getAvatar(socket.data.uid);
      } catch (error) {
        console.error("[Socket.IO] no se pudo consultar avatar persistido:", error);
        responderAck(ack, {
          ok: false,
          code: "AVATAR_LOOKUP_FAILED",
          message: "No se pudo consultar el avatar guardado.",
        });
        return;
      }
      if (!socket.connected) return;
      if (avatarPersistido === null) {
        responderAck(ack, {
          ok: false,
          code: "AVATAR_NOT_PERSISTED",
          message: "No se encontró un avatar guardado para esta cuenta.",
        });
        return;
      }
      if (avatarPersistido !== data.avatar) {
        responderAck(ack, {
          ok: false,
          code: "AVATAR_NOT_PERSISTED",
          message: "El avatar todavía no coincide con el perfil guardado.",
        });
        return;
      }

      const salas = presence.actualizarAvatar(socket.data.uid, avatarPersistido);
      for (const roomId of salas) {
        const sala = vigilancia.obtener(roomId);
        if (sala && !sala.cerrada) {
          io.to(canalSala(roomId)).emit("avatar:updated", {
            uid: socket.data.uid,
            avatar: avatarPersistido,
          });
        }
      }
      responderAck(ack, { ok: true });
    });
    socket.on("media:state", async (payload, ack) => {
      const roomId = leerRoomId(payload);
      const data = leerObjeto(payload);
      if (
        !roomId ||
        typeof data?.cameraEnabled !== "boolean" ||
        typeof data?.microphoneEnabled !== "boolean"
      ) {
        rechazar(
          socket,
          ack,
          "INVALID_MEDIA_STATE",
          "El estado de cámara y micrófono no es válido.",
          roomId ?? undefined,
        );
        return;
      }
      const sala = vigilancia.obtener(roomId);
      const membresia = presence.obtenerMembresia(
        roomId,
        socket.id,
        socket.data.uid,
      );
      if (!sala || sala.cerrada || !membresia) {
        rechazar(
          socket,
          ack,
          "NOT_IN_ROOM",
          "Debes ingresar a la sala para actualizar tus dispositivos.",
          roomId,
        );
        return;
      }
      if (estadosPendientes >= 8) {
        rechazar(
          socket,
          ack,
          "TOO_MANY_PENDING_MEDIA_STATES",
          "Espera a que termine la actualización.",
          roomId,
        );
        return;
      }
      const version = (versionesEstado.get(roomId) ?? 0) + 1;
      versionesEstado.set(roomId, version);
      estadosPendientes++;
      try {
        await verificarSesionActual(socket, dependencies.verifyIdToken);
      } catch (error) {
        if (
          socket.connected &&
          presence.obtenerMembresia(roomId, socket.id, socket.data.uid) ===
            membresia
        ) {
          emitirErrorSesion(socket, roomId, error);
          const code =
            error instanceof Error ? error.message : "AUTH_UNAVAILABLE";
          responderAck(ack, {
            ok: false,
            code,
            message: "No se pudo verificar tu sesión.",
          });
        }
        return;
      } finally {
        estadosPendientes--;
      }
      if (
        !socket.connected ||
        sala.cerrada ||
        presence.obtenerMembresia(roomId, socket.id, socket.data.uid) !==
          membresia
      ) {
        responderAck(ack, {
          ok: false,
          code: "NOT_IN_ROOM",
          message: "Ya no estás en la sala.",
        });
        return;
      }
      // Un cambio más reciente ya reemplaza a este: se confirma sin volver a difundirlo.
      if (versionesEstado.get(roomId) !== version) {
        responderAck(ack, { ok: true });
        return;
      }
      const estado = {
        cameraEnabled: data.cameraEnabled as boolean,
        microphoneEnabled: data.microphoneEnabled as boolean,
      };
      presence.actualizarEstado(roomId, socket.id, estado);
      const autor = presence.obtenerConexion(roomId, socket.id);
      io.to(canalSala(roomId)).emit("media:state", {
        roomId,
        socketId: socket.id,
        uid: socket.data.uid,
        displayName: autor?.displayName ?? "Usuario",
        ...estado,
      });
      responderAck(ack, { ok: true });
    });
    socket.on("screen:start", async (payload, ack) => {
      const roomId = leerRoomId(payload);
      if (!roomId) {
        rechazar(socket, ack, "INVALID_ROOM_ID", "El ID de sala no es válido.");
        return;
      }
      const sala = vigilancia.obtener(roomId);
      const membresia = presence.obtenerMembresia(
        roomId,
        socket.id,
        socket.data.uid,
      );
      if (!sala || sala.cerrada || !membresia) {
        rechazar(
          socket,
          ack,
          "NOT_IN_ROOM",
          "Debes ingresar a la sala para compartir tu pantalla.",
          roomId,
        );
        return;
      }
      const actual = pantallas.obtener(roomId);
      if (actual && actual.socketId !== socket.id) {
        rechazar(
          socket,
          ack,
          "SCREEN_ALREADY_SHARED",
          `${actual.displayName} ya está compartiendo su pantalla.`,
          roomId,
        );
        return;
      }
      if (pantallasPendientes >= MAX_PANTALLAS_PENDIENTES) {
        rechazar(
          socket,
          ack,
          "TOO_MANY_PENDING_SCREEN_REQUESTS",
          "Espera a que termine la solicitud anterior.",
          roomId,
        );
        return;
      }
      pantallasPendientes++;
      try {
        await verificarSesionActual(socket, dependencies.verifyIdToken);
      } catch (error) {
        if (
          socket.connected &&
          presence.obtenerMembresia(roomId, socket.id, socket.data.uid) ===
            membresia
        ) {
          emitirErrorSesion(socket, roomId, error);
          const code =
            error instanceof Error ? error.message : "AUTH_UNAVAILABLE";
          responderAck(ack, {
            ok: false,
            code,
            message: "No se pudo verificar tu sesión.",
          });
        }
        return;
      } finally {
        pantallasPendientes--;
      }
      // La sesión se verificó de forma asíncrona: se revalida que siga en la misma sala.
      if (
        !socket.connected ||
        sala.cerrada ||
        presence.obtenerMembresia(roomId, socket.id, socket.data.uid) !==
          membresia
      ) {
        responderAck(ack, {
          ok: false,
          code: "NOT_IN_ROOM",
          message: "Ya no estás en la sala.",
        });
        return;
      }
      const conexion = presence.obtenerConexion(roomId, socket.id);
      const resultado = pantallas.iniciar(roomId, {
        socketId: socket.id,
        uid: socket.data.uid,
        displayName: conexion?.displayName ?? "Usuario",
        avatar: conexion?.avatar ?? "",
      });
      if (!resultado.ok) {
        rechazar(
          socket,
          ack,
          "SCREEN_ALREADY_SHARED",
          `${resultado.presentadorActual.displayName} ya está compartiendo su pantalla.`,
          roomId,
        );
        return;
      }
      emitirEstadoPantalla(io, pantallas, roomId, "started");
      responderAck(ack, { ok: true });
    });
    socket.on("screen:stop", (payload, ack) => {
      const roomId = leerRoomId(payload);
      const reason = leerObjeto(payload)?.reason ?? "stopped";
      if (!roomId || (reason !== "stopped" && reason !== "lost")) {
        rechazar(
          socket,
          ack,
          "INVALID_SCREEN_STATE",
          "La solicitud para dejar de compartir no es válida.",
          roomId ?? undefined,
        );
        return;
      }
      // Detener no exige volver a verificar el token: solo reduce lo que se comparte.
      if (!presence.tieneConexion(roomId, socket.id, socket.data.uid)) {
        rechazar(
          socket,
          ack,
          "NOT_IN_ROOM",
          "Debes ingresar a la sala para dejar de compartir.",
          roomId,
        );
        return;
      }
      if (!pantallas.detener(roomId, socket.id)) {
        // Idempotente: si ya no presentaba (p. ej. doble clic), se confirma sin difundir.
        responderAck(ack, { ok: true });
        return;
      }
      emitirEstadoPantalla(io, pantallas, roomId, reason);
      responderAck(ack, { ok: true });
    });

    socket.on("webrtc:signal", async (payload) => {
      const roomId = leerRoomId(payload);
      const data = leerObjeto(payload);
      const targetId = data?.targetId;
      const signal = leerObjeto(data?.signal);
      if (
        !roomId ||
        typeof targetId !== "string" ||
        targetId === socket.id ||
        !signal
      ) {
        emitirError(
          socket,
          "INVALID_SIGNAL",
          "La señal no es válida.",
          roomId ?? undefined,
        );
        return;
      }
      const target = io.sockets.sockets.get(targetId);
      const sala = vigilancia.obtener(roomId);
      if (
        !sala ||
        sala.cerrada ||
        !presence.tieneConexion(roomId, socket.id, socket.data.uid)
      ) {
        emitirError(
          socket,
          "NOT_IN_ROOM",
          "Debes ingresar a la sala para enviar señales WebRTC.",
          roomId,
        );
        return;
      }
      if (
        !target ||
        !presence.tieneConexion(roomId, target.id, target.data.uid)
      ) {
        notificarPeerNoDisponible(socket, roomId, targetId);
        return;
      }
      const clavesPermitidas =
        signal.type === "candidate"
          ? ["type", "candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"]
          : ["type", "sdp"];
      const valida =
        Object.keys(signal).every((clave) =>
          clavesPermitidas.includes(clave),
        ) &&
        (signal.type === "offer" || signal.type === "answer"
          ? typeof signal.sdp === "string" &&
            signal.sdp.length > 0 &&
            signal.sdp.length <= 65536
          : signal.type === "candidate" &&
            typeof signal.candidate === "string" &&
            signal.candidate.length <= 4096 &&
            (signal.sdpMid == null ||
              (typeof signal.sdpMid === "string" &&
                signal.sdpMid.length <= 256)) &&
            (signal.sdpMLineIndex == null ||
              (Number.isInteger(signal.sdpMLineIndex) &&
                (signal.sdpMLineIndex as number) >= 0)) &&
            (signal.usernameFragment == null ||
              (typeof signal.usernameFragment === "string" &&
                signal.usernameFragment.length <= 256)));
      if (!valida || JSON.stringify(signal).length > 65536) {
        emitirError(socket, "INVALID_SIGNAL", "La señal no es válida.", roomId);
        return;
      }
      if (senalesPendientes >= 64) {
        emitirError(
          socket,
          "TOO_MANY_PENDING_SIGNALS",
          "Espera a que terminen las señales pendientes.",
          roomId,
        );
        return;
      }
      const membresiaEmisor = presence.obtenerMembresia(
        roomId,
        socket.id,
        socket.data.uid,
      );
      const membresiaDestino = presence.obtenerMembresia(
        roomId,
        target.id,
        target.data.uid,
      );
      senalesPendientes++;
      try {
        await verificarSesionActual(socket, dependencies.verifyIdToken);
      } catch (error) {
        if (
          socket.connected &&
          presence.obtenerMembresia(roomId, socket.id, socket.data.uid) ===
            membresiaEmisor
        )
          emitirErrorSesion(socket, roomId, error);
        return;
      } finally {
        senalesPendientes--;
      }
      if (
        !socket.connected ||
        sala.cerrada ||
        !membresiaEmisor ||
        presence.obtenerMembresia(roomId, socket.id, socket.data.uid) !==
          membresiaEmisor
      )
        return;
      if (
        !target.connected ||
        !membresiaDestino ||
        presence.obtenerMembresia(roomId, target.id, target.data.uid) !==
          membresiaDestino
      ) {
        notificarPeerNoDisponible(socket, roomId, targetId);
        return;
      }
      target.emit("webrtc:signal", { roomId, fromId: socket.id, signal });
    });
    socket.on("message:send", (payload) => {
      if (enviosPendientes >= MAX_ENVIOS_PENDIENTES) {
        emitirError(
          socket,
          "TOO_MANY_PENDING_MESSAGES",
          "Espera a que terminen tus envíos pendientes.",
          leerRoomId(payload) ?? undefined,
        );
        return;
      }
      enviosPendientes++;
      void enviarMensaje(
        socket,
        payload,
        dependencies,
        presence,
        io,
        vigilancia,
      ).finally(() => {
        enviosPendientes--;
      });
    });
    socket.on("disconnecting", () => {
      for (const canal of socket.rooms) {
        if (!canal.startsWith("study-room:")) continue;
        const roomId = canal.slice("study-room:".length);
        if (presence.tieneConexion(roomId, socket.id, socket.data.uid))
          socket
            .to(canal)
            .emit("webrtc:peer-left", { roomId, socketId: socket.id });
      }
    });
    socket.on("disconnect", () => {
      for (const admision of pendientes.values()) admision.cancelar();
      // Limpieza automática: el presentador que pierde la conexión deja de presentar.
      for (const roomId of pantallas.quitarSocket(socket.id)) {
        emitirEstadoPantalla(io, pantallas, roomId, "disconnected");
      }
      for (const salida of presence.quitarSocket(socket.id)) {
        vigilancia.liberarSiVacia(salida.roomId);
        io.to(canalSala(salida.roomId)).emit("presence:update", {
          roomId: salida.roomId,
          ...salida.usuario,
          status: "offline",
        });
        emitirConteoPresencia(io, presence, salida.roomId);
      }
      salasObservadasPorSocket.delete(socket.id);
    });
  });
}
