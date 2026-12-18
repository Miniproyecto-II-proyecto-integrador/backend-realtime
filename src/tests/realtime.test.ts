import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { setTimeout as esperar } from "node:timers/promises";
import firebaseApp = require("firebase-admin/app");
import firebaseAuth = require("firebase-admin/auth");
import { io as crearCliente, Socket as SocketCliente } from "socket.io-client";
import { crearServidorRealtime } from "../app";
import { verificarTokenFirebase } from "../middlewares/socketAuth";
import { PresenceTracker } from "../services/presence.service";
import {
  AvatarUpdatedPayload,
  ClientToServerEvents,
  MensajeNuevoPayload,
  PresenceCountPayload,
  PresenceUpdatePayload,
  SalaActualizadaPayload,
  SalaErrorPayload,
  SalaUnidaPayload,
  ServerToClientEvents,
} from "../types/events";
import { MensajePersistido } from "../types/message";
import { EstadoSalaObservada } from "../types/room";
import { RealtimeDependencies } from "../sockets";
import {
  PerfilEmisorNoEncontradoError,
  SalaNoEncontradaError,
} from "../types/domainErrors";
import { leerIceServers } from "../config/env";

type Cliente = SocketCliente<ServerToClientEvents, ClientToServerEvents>;

const salas = new Map([
  ["room-a", { id: "room-a", nombre: "Sala A", ownerUid: "owner-a" }],
  ["room-b", { id: "room-b", nombre: "Sala B", ownerUid: "owner-b" }],
]);

interface Harness {
  url: string;
  app: ReturnType<typeof crearServidorRealtime>;
  clients: Set<Cliente>;
  messages: MensajePersistido[];
  suscripciones: Map<string, Suscripcion[]>;
  cerrarSala(id: string, notificar?: boolean): void;
  renombrarSala(roomId: string, nombre: string): void;
  connect(token?: string): Cliente;
  close(): Promise<void>;
}

interface Suscripcion {
  activa: boolean;
  notificar(estado: EstadoSalaObservada): void;
  fallar(error: Error): void;
}

async function crearHarness(
  overrides: Partial<RealtimeDependencies> = {},
): Promise<Harness> {
  const messages: MensajePersistido[] = [];
  const salasPersistidas = new Map(salas);
  const cerradas = new Set<string>();
  const suscripciones = new Map<string, Suscripcion[]>();

  function leerEstadoSala(roomId: string): EstadoSalaObservada {
    const sala = salasPersistidas.get(roomId);
    return sala && !cerradas.has(roomId)
      ? { activa: true, nombre: sala.nombre }
      : { activa: false };
  }

  function notificarEstadoSala(roomId: string): void {
    const estado = leerEstadoSala(roomId);
    for (const suscripcion of suscripciones.get(roomId) ?? []) {
      if (suscripcion.activa) suscripcion.notificar(estado);
    }
  }

  const dependencies: RealtimeDependencies = {
    async verifyIdToken(token) {
      const users: Record<string, { uid: string; name: string }> = {
        alice: { uid: "uid-alice", name: "Alice" },
        alice2: { uid: "uid-alice", name: "Alice" },
        bob: { uid: "uid-bob", name: "Bob" },
        guest: { uid: "uid-guest", name: "Guest" },
        "owner-a": { uid: "owner-a", name: "Owner A" },
        "owner-b": { uid: "owner-b", name: "Owner B" },
      };
      const user = users[token];
      if (user) return user;
      if (token === "expired") {
        throw Object.assign(new Error("expired token"), {
          code: "auth/id-token-expired",
        });
      }
      throw Object.assign(new Error("invalid token"), {
        code: "auth/invalid-id-token",
      });
    },
    async getProfile(uid) {
      return {
        username:
          (
            {
              "uid-alice": "Alice",
              "uid-bob": "Bob",
              "uid-guest": "Guest",
            } as Record<string, string>
          )[uid] ?? "Usuario",
        avatar: "avatar-1",
      };
    },
    async getAvatar() {
      return "avatar-1";
    },
    async getRoom(roomId) {
      return cerradas.has(roomId)
        ? null
        : (salasPersistidas.get(roomId) ?? null);
    },
    watchRoom(roomId, alCambiar, alFallar) {
      const suscripcion = {
        activa: true,
        notificar: alCambiar,
        fallar: alFallar,
      };
      const anteriores = suscripciones.get(roomId) ?? [];
      anteriores.push(suscripcion);
      suscripciones.set(roomId, anteriores);
      queueMicrotask(() => {
        if (suscripcion.activa) alCambiar(leerEstadoSala(roomId));
      });
      return () => {
        suscripcion.activa = false;
      };
    },
    async saveMessage(input) {
      if (cerradas.has(input.roomId)) throw new SalaNoEncontradaError();
      const message: MensajePersistido = {
        id: `message-${messages.length + 1}`,
        ...input,
        createdAt: new Date().toISOString(),
      };
      messages.push(message);
      return message;
    },
    ...overrides,
  };
  const app = crearServidorRealtime(dependencies, []);
  await new Promise<void>((resolve) => app.httpServer.listen(0, resolve));
  const address = app.httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("No se pudo obtener el puerto temporal del servidor");
  }

  const clients = new Set<Cliente>();
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    app,
    clients,
    messages,
    suscripciones,
    cerrarSala(roomId, notificar = true) {
      cerradas.add(roomId);
      if (notificar) notificarEstadoSala(roomId);
    },
    renombrarSala(roomId, nombre) {
      const sala = salasPersistidas.get(roomId);
      assert.ok(sala);
      salasPersistidas.set(roomId, { ...sala, nombre });
      notificarEstadoSala(roomId);
    },
    connect(token) {
      const client = crearCliente(url, {
        auth: token ? { token } : {},
        transports: ["websocket"],
        reconnection: false,
        forceNew: true,
      }) as Cliente;
      clients.add(client);
      return client;
    },
    async close() {
      for (const client of clients) client.disconnect();
      await new Promise<void>((resolve) => app.io.close(() => resolve()));
    },
  };
}

function diferir<T>() {
  let resolver!: (value: T) => void;
  let rechazar!: (error: Error) => void;
  const promesa = new Promise<T>((resolve, reject) => {
    resolver = resolve;
    rechazar = reject;
  });
  return { promesa, resolver, rechazar };
}

function salaEliminada(cliente: Cliente): Promise<{ roomId: string }> {
  return new Promise((resolve) => cliente.once("room:deleted", resolve));
}

async function conectado(cliente: Cliente): Promise<void> {
  if (cliente.connected) return;
  await new Promise<void>((resolve, reject) => {
    cliente.once("connect", resolve);
    cliente.once("connect_error", reject);
  });
}

async function ingresar(
  cliente: Cliente,
  roomId: string,
): Promise<SalaUnidaPayload> {
  const respuesta = new Promise<SalaUnidaPayload>((resolve) => {
    cliente.once("room:joined", resolve);
  });
  cliente.emit("room:join", { roomId });
  return respuesta;
}

async function errorDeSala(
  cliente: Cliente,
  emitir: () => void,
): Promise<SalaErrorPayload> {
  const respuesta = new Promise<SalaErrorPayload>((resolve) => {
    cliente.once("room:error", resolve);
  });
  emitir();
  return respuesta;
}

async function presencia(
  cliente: Cliente,
  uid: string,
  status: "online" | "offline",
): Promise<PresenceUpdatePayload> {
  return new Promise<PresenceUpdatePayload>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`No llegó presencia ${status} para ${uid}`)),
      1500,
    );
    const listener = (payload: PresenceUpdatePayload) => {
      if (payload.uid !== uid || payload.status !== status) return;
      clearTimeout(timer);
      cliente.off("presence:update", listener);
      resolve(payload);
    };
    cliente.on("presence:update", listener);
  });
}

async function cerrarHarnesses(harnesses: Set<Harness>): Promise<void> {
  await Promise.all([...harnesses].map((harness) => harness.close()));
}

describe("servidor realtime", () => {
  const harnesses = new Set<Harness>();
  afterEach(async () => {
    await cerrarHarnesses(harnesses);
    harnesses.clear();
  });

  async function nuevoHarness(): Promise<Harness> {
    const harness = await crearHarness();
    harnesses.add(harness);
    return harness;
  }

  it(
    "distribuye el username y avatar del perfil en presencia y WebRTC",
    { timeout: 5_000 },
    async () => {
      const harness = await crearHarness({
        getProfile: async (uid) => ({
          username: uid === "uid-alice" ? "alice_study" : "bob_study",
          avatar: uid === "uid-alice" ? "avatar-2" : "avatar-3",
        }),
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      assert.deepEqual((await ingresar(alice, "room-a")).onlineUsers, [
        { uid: "uid-alice", displayName: "alice_study", avatar: "avatar-2" },
      ]);
      const online = presencia(alice, "uid-bob", "online");
      const joined = new Promise<
        import("../types/events").ParticipanteConexion
      >((resolve) => alice.once("webrtc:peer-joined", resolve));
      const peers = new Promise<
        import("../types/events").ParticipanteConexion[]
      >((resolve) => bob.once("webrtc:peers", ({ peers }) => resolve(peers)));
      await ingresar(bob, "room-a");
      assert.equal((await online).avatar, "avatar-3");
      assert.equal((await joined).displayName, "bob_study");
      assert.equal((await joined).avatar, "avatar-3");
      assert.equal((await peers)[0].avatar, "avatar-2");
      assert.equal((await peers)[0].displayName, "alice_study");
    },
  );

  it(
    "envía conteo cero y limpia la suscripción al eliminar una sala",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const owner = harness.connect("owner-a");
      const alice = harness.connect("alice");
      await Promise.all([owner, alice].map(conectado));

      const inicial = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      await owner
        .timeout(2_000)
        .emitWithAck("presence:watch", { roomIds: ["room-a"] });
      await inicial;
      const conteoAlice = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      await ingresar(alice, "room-a");
      assert.deepEqual(await conteoAlice, { roomId: "room-a", count: 1 });

      const conteoCero = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      const eliminada = salaEliminada(alice);
      harness.cerrarSala("room-a");

      assert.deepEqual(await conteoCero, { roomId: "room-a", count: 0 });
      assert.equal((await eliminada).roomId, "room-a");
      assert.deepEqual(
        await owner
          .timeout(2_000)
          .emitWithAck("presence:watch", { roomIds: ["room-a"] }),
        {
          ok: false,
          code: "ROOM_NOT_FOUND",
          message: "No se encontró una sala propia para observar.",
        },
      );
    },
  );

  it(
    "sincroniza los estados de dispositivos y los entrega a quien entra después",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      const guest = harness.connect("guest");
      await Promise.all([alice, bob, guest].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(guest, "room-b");
      let filtraciones = 0;
      guest.on("media:state", () => filtraciones++);
      const actualizado = new Promise<unknown>((resolve) =>
        alice.once("media:state", resolve),
      );
      alice.emit("media:state", {
        roomId: "room-a",
        cameraEnabled: true,
        microphoneEnabled: false,
      });
      assert.deepEqual(await actualizado, {
        roomId: "room-a",
        socketId: alice.id,
        uid: "uid-alice",
        displayName: "Alice",
        cameraEnabled: true,
        microphoneEnabled: false,
      });
      const listado = new Promise<
        import("../types/events").ParticipanteConexion[]
      >((resolve) => bob.once("webrtc:peers", ({ peers }) => resolve(peers)));
      await ingresar(bob, "room-a");
      assert.deepEqual(await listado, [
        {
          socketId: alice.id,
          uid: "uid-alice",
          displayName: "Alice",
          avatar: "avatar-1",
          cameraEnabled: true,
          microphoneEnabled: false,
        },
      ]);
      assert.equal(filtraciones, 0);
      const invalido = await errorDeSala(guest, () =>
        guest.emit("media:state", {
          roomId: "room-a",
          cameraEnabled: false,
          microphoneEnabled: false,
        }),
      );
      assert.equal(invalido.code, "NOT_IN_ROOM");
      const salida = new Promise<void>((resolve) =>
        alice.once("room:left", () => resolve()),
      );
      alice.emit("room:leave", { roomId: "room-a" });
      await salida;
      const listadoNuevo = new Promise<
        import("../types/events").ParticipanteConexion[]
      >((resolve) => alice.once("webrtc:peers", ({ peers }) => resolve(peers)));
      await ingresar(alice, "room-a");
      assert.equal((await listadoNuevo)[0].cameraEnabled, null);
    },
  );

  it(
    "sincroniza conteos únicos al anfitrión sin agregarlo como participante",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const owner = harness.connect("owner-a");
      const alice = harness.connect("alice");
      const alice2 = harness.connect("alice2");
      const bob = harness.connect("bob");
      const guest = harness.connect("guest");
      await Promise.all([owner, alice, alice2, bob, guest].map(conectado));

      const conteos: PresenceCountPayload[] = [];
      owner.on("presence:count", (payload) => conteos.push(payload));
      const suscripcion = await owner
        .timeout(2_000)
        .emitWithAck("presence:watch", { roomIds: ["room-a"] });
      assert.deepEqual(suscripcion, { ok: true });
      await esperar(10);
      assert.deepEqual(conteos, [{ roomId: "room-a", count: 0 }]);

      const noEsPropietario = await guest
        .timeout(2_000)
        .emitWithAck("presence:watch", { roomIds: ["room-a"] });
      assert.equal(noEsPropietario.ok, false);
      assert.equal(
        noEsPropietario.ok === false && noEsPropietario.code,
        "ROOM_NOT_FOUND",
      );

      const paresAlice = new Promise<
        import("../types/events").ParticipanteConexion[]
      >((resolve) => alice.once("webrtc:peers", ({ peers }) => resolve(peers)));
      const aliceOnline = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      await ingresar(alice, "room-a");
      assert.deepEqual(await paresAlice, []);
      assert.deepEqual(await aliceOnline, { roomId: "room-a", count: 1 });

      await ingresar(alice2, "room-a");
      await esperar(20);
      assert.equal(conteos.length, 2);

      const bobOnline = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      await ingresar(bob, "room-a");
      assert.deepEqual(await bobOnline, { roomId: "room-a", count: 2 });

      const salidaAlice = new Promise<void>((resolve) =>
        alice.once("room:left", () => resolve()),
      );
      alice.emit("room:leave", { roomId: "room-a" });
      await salidaAlice;
      await esperar(20);
      assert.equal(conteos.length, 3);

      const aliceOffline = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      const salidaAlice2 = new Promise<void>((resolve) =>
        alice2.once("room:left", () => resolve()),
      );
      alice2.emit("room:leave", { roomId: "room-a" });
      await salidaAlice2;
      assert.deepEqual(await aliceOffline, { roomId: "room-a", count: 1 });

      const bobOffline = new Promise<PresenceCountPayload>((resolve) =>
        owner.once("presence:count", resolve),
      );
      bob.disconnect();
      assert.deepEqual(await bobOffline, { roomId: "room-a", count: 0 });
    },
  );

  it(
    "confirma media:state con ack y lo rechaza fuera de la sala (US-13)",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");

      // Caso éxito: el emisor recibe { ok: true } y los demás ven quién hizo el cambio
      const anunciado = new Promise<import("../types/events").MediaStateCambio>(
        (resolve) => bob.once("media:state", resolve),
      );
      const ack = await alice.timeout(2_000).emitWithAck("media:state", {
        roomId: "room-a",
        cameraEnabled: false,
        microphoneEnabled: false,
      });
      assert.deepEqual(ack, { ok: true });
      const cambio = await anunciado;
      assert.equal(cambio.displayName, "Alice");
      assert.equal(cambio.microphoneEnabled, false);

      // Caso error: sala a la que no ingresó → ack con ok: false
      const rechazo = await alice.timeout(2_000).emitWithAck("media:state", {
        roomId: "room-b",
        cameraEnabled: true,
        microphoneEnabled: true,
      });
      assert.deepEqual(rechazo, {
        ok: false,
        code: "NOT_IN_ROOM",
        message: "Debes ingresar a la sala para actualizar tus dispositivos.",
      });

      // Caso error: payload inválido → ack con ok: false
      const invalido = await alice.timeout(2_000).emitWithAck("media:state", {
        roomId: "room-a",
        cameraEnabled: "si",
        microphoneEnabled: true,
      } as never);
      assert.equal(invalido.ok, false);
    },
  );

  it(
    "difunde solo el avatar persistido a las salas donde el usuario está presente",
    { timeout: 5_000 },
    async () => {
      let avatarAlice = "avatar-1";
      const harness = await crearHarness({
        getProfile: async (uid) => ({
          username: uid === "uid-alice" ? "Alice" : "Usuario",
          avatar: uid === "uid-alice" ? avatarAlice : "avatar-1",
        }),
        getAvatar: async (uid) =>
          uid === "uid-alice" ? avatarAlice : "avatar-1",
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      const guest = harness.connect("guest");
      await Promise.all([alice, bob, guest].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");
      await ingresar(guest, "room-b");

      let filtraciones = 0;
      let actualizacionesBob = 0;
      guest.on("avatar:updated", () => filtraciones++);
      bob.on("avatar:updated", () => actualizacionesBob++);
      const ajeno = await alice.timeout(2_000).emitWithAck("avatar:update", {
        uid: "uid-bob",
        avatar: "avatar-2",
      });
      assert.equal(ajeno.ok, false);
      assert.equal(ajeno.ok === false && ajeno.code, "UID_MISMATCH");

      const demasiadoLargo = await alice
        .timeout(2_000)
        .emitWithAck("avatar:update", { avatar: "a".repeat(2049) });
      assert.deepEqual(demasiadoLargo, {
        ok: false,
        code: "INVALID_AVATAR",
        message: "El avatar no es válido.",
      });

      const noPersistido = await alice.timeout(2_000).emitWithAck(
        "avatar:update",
        { uid: "uid-alice", avatar: "avatar-2" },
      );
      assert.equal(noPersistido.ok, false);
      assert.equal(
        noPersistido.ok === false && noPersistido.code,
        "AVATAR_NOT_PERSISTED",
      );
      await esperar(20);
      assert.equal(actualizacionesBob, 0);

      avatarAlice = "https://storage.example/avatars/alice.png";
      const anunciado = new Promise<AvatarUpdatedPayload>((resolve) =>
        bob.once("avatar:updated", resolve),
      );
      assert.deepEqual(
        await alice
          .timeout(2_000)
          .emitWithAck("avatar:update", {
            avatar: avatarAlice,
          }),
        { ok: true },
      );
      assert.deepEqual(await anunciado, {
        uid: "uid-alice",
        avatar: avatarAlice,
      });
      assert.equal(actualizacionesBob, 1);
      await esperar(20);
      assert.equal(filtraciones, 0);

      const desconectado = presencia(bob, "uid-alice", "offline");
      const salida = new Promise<void>((resolve) =>
        alice.once("room:left", () => resolve()),
      );
      alice.emit("room:leave", { roomId: "room-a" });
      await salida;
      assert.equal((await desconectado).status, "offline");

      const alice2 = harness.connect("alice2");
      await conectado(alice2);
      const reconectado = presencia(bob, "uid-alice", "online");
      const parNuevo = new Promise<
        import("../types/events").ParticipanteConexion & { roomId: string }
      >((resolve) => bob.once("webrtc:peer-joined", resolve));
      const salaUnidaAlice2 = await ingresar(alice2, "room-a");
      assert.equal(
        salaUnidaAlice2.onlineUsers.find(({ uid }) => uid === "uid-alice")
          ?.avatar,
        avatarAlice,
      );
      assert.equal((await reconectado).avatar, avatarAlice);
      assert.equal((await parNuevo).avatar, avatarAlice);

      const salidaBob = new Promise<void>((resolve) =>
        bob.once("room:left", () => resolve()),
      );
      bob.emit("room:leave", { roomId: "room-a" });
      await salidaBob;
      const peers = new Promise<
        import("../types/events").ParticipanteConexion[]
      >((resolve) => bob.once("webrtc:peers", ({ peers }) => resolve(peers)));
      const salaUnidaBob = await ingresar(bob, "room-a");
      assert.equal((await peers)[0].avatar, avatarAlice);
      assert.equal(
        salaUnidaBob.onlineUsers.find(({ uid }) => uid === "uid-alice")?.avatar,
        avatarAlice,
      );
    },
  );

  it(
    "responde error y no difunde si no puede consultar el avatar persistido",
    { timeout: 5_000 },
    async () => {
      const harness = await crearHarness({
        async getAvatar() {
          throw new Error("Firestore unavailable");
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");

      let difundido = false;
      bob.on("avatar:updated", () => {
        difundido = true;
      });
      assert.deepEqual(
        await alice.timeout(2_000).emitWithAck("avatar:update", {
          avatar: "avatar-1",
        }),
        {
          ok: false,
          code: "AVATAR_LOOKUP_FAILED",
          message: "No se pudo consultar el avatar guardado.",
        },
      );
      await esperar(20);
      assert.equal(difundido, false);
    },
  );

  it(
    "revalida el token Firebase antes de aceptar avatar:update",
    { timeout: 5_000 },
    async () => {
      let revocado = false;
      const harness = await crearHarness({
        async verifyIdToken(token) {
          if (token === "alice" && revocado) {
            throw Object.assign(new Error("revoked"), {
              code: "auth/id-token-revoked",
            });
          }
          const users: Record<string, { uid: string; name: string }> = {
            alice: { uid: "uid-alice", name: "Alice" },
            bob: { uid: "uid-bob", name: "Bob" },
          };
          const user = users[token];
          if (user) return user;
          throw Object.assign(new Error("invalid token"), {
            code: "auth/invalid-id-token",
          });
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");

      let recibido = false;
      bob.on("avatar:updated", () => {
        recibido = true;
      });
      revocado = true;
      const respuesta = await alice.timeout(2_000).emitWithAck("avatar:update", {
        avatar: "avatar-1",
      });
      assert.deepEqual(respuesta, {
        ok: false,
        code: "INVALID_TOKEN",
        message: "Tu sesión no es válida.",
      });
      await esperar(20);
      assert.equal(recibido, false);
    },
  );

  function estadoPantalla(
    cliente: Cliente,
    reason: import("../types/events").MotivoPantalla,
  ): Promise<import("../types/events").ScreenStatePayload> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`No llegó screen:state ${reason}`)),
        1500,
      );
      const listener = (
        payload: import("../types/events").ScreenStatePayload,
      ) => {
        if (payload.reason !== reason) return;
        clearTimeout(timer);
        cliente.off("screen:state", listener);
        resolve(payload);
      };
      cliente.on("screen:state", listener);
    });
  }

  it(
    "comparte pantalla, confirma con ack y la detiene para toda la sala (US-14)",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      const guest = harness.connect("guest");
      await Promise.all([alice, bob, guest].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");
      await ingresar(guest, "room-b");
      let filtraciones = 0;
      guest.on("screen:state", () => filtraciones++);

      const inicioBob = estadoPantalla(bob, "started");
      const inicioAlice = estadoPantalla(alice, "started");
      assert.deepEqual(
        await alice
          .timeout(2_000)
          .emitWithAck("screen:start", { roomId: "room-a" }),
        { ok: true },
      );
      const inicio = await inicioBob;
      assert.equal(inicio.presenter?.socketId, alice.id);
      assert.equal(inicio.presenter?.displayName, "Alice");
      assert.ok(inicio.presenter?.startedAt);
      assert.equal((await inicioAlice).presenter?.uid, "uid-alice");

      const ocupado = await bob
        .timeout(2_000)
        .emitWithAck("screen:start", { roomId: "room-a" });
      assert.equal(ocupado.ok, false);
      assert.equal(
        ocupado.ok === false && ocupado.code,
        "SCREEN_ALREADY_SHARED",
      );

      const ajeno = await guest
        .timeout(2_000)
        .emitWithAck("screen:stop", { roomId: "room-a" });
      assert.equal(ajeno.ok === false && ajeno.code, "NOT_IN_ROOM");

      const fin = estadoPantalla(bob, "stopped");
      assert.deepEqual(
        await alice
          .timeout(2_000)
          .emitWithAck("screen:stop", { roomId: "room-a" }),
        { ok: true },
      );
      assert.equal((await fin).presenter, null);
      assert.deepEqual(
        await alice
          .timeout(2_000)
          .emitWithAck("screen:stop", { roomId: "room-a" }),
        { ok: true },
      );
      assert.equal(filtraciones, 0);
    },
  );

  it(
    "informa la presentación a quien llega tarde y avisa si se perdió (US-14)",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      const vacio = estadoPantalla(alice, "sync");
      await ingresar(alice, "room-a");
      assert.equal((await vacio).presenter, null);
      await alice
        .timeout(2_000)
        .emitWithAck("screen:start", { roomId: "room-a" });
      const tarde = estadoPantalla(bob, "sync");
      await ingresar(bob, "room-a");
      assert.equal((await tarde).presenter?.socketId, alice.id);
      const perdida = estadoPantalla(bob, "lost");
      await alice
        .timeout(2_000)
        .emitWithAck("screen:stop", { roomId: "room-a", reason: "lost" });
      assert.equal((await perdida).presenter, null);
      const invalido = await alice
        .timeout(2_000)
        .emitWithAck("screen:stop", { roomId: "room-a", reason: "x" } as never);
      assert.equal(
        invalido.ok === false && invalido.code,
        "INVALID_SCREEN_STATE",
      );
    },
  );

  it(
    "limpia la presentación cuando el presentador sale o se desconecta (US-14)",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");
      await alice
        .timeout(2_000)
        .emitWithAck("screen:start", { roomId: "room-a" });
      const salida = estadoPantalla(bob, "left");
      alice.emit("room:leave", { roomId: "room-a" });
      assert.equal((await salida).presenter, null);

      await bob
        .timeout(2_000)
        .emitWithAck("screen:start", { roomId: "room-a" });
      await ingresar(alice, "room-a");
      const desconexion = estadoPantalla(alice, "disconnected");
      bob.disconnect();
      assert.equal((await desconexion).presenter, null);
      assert.equal(harness.app.pantallas.obtener("room-a"), null);
    },
  );

  it(
    "borra la presentación cuando se elimina la sala (US-14)",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      await alice
        .timeout(2_000)
        .emitWithAck("screen:start", { roomId: "room-a" });
      const eliminada = salaEliminada(alice);
      harness.cerrarSala("room-a");
      await eliminada;
      assert.equal(harness.app.pantallas.obtener("room-a"), null);
    },
  );

  it(
    "conserva el estado más reciente si Auth termina fuera de orden",
    { timeout: 5_000 },
    async () => {
      const primera = diferir<{ uid: string; name?: string }>();
      let bloquear = false;
      let llamadas = 0;
      const harness = await crearHarness({
        verifyIdToken: async () => {
          if (bloquear && ++llamadas === 1) return primera.promesa;
          return { uid: "uid-alice", name: "Alice" };
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      bloquear = true;
      alice.emit("media:state", {
        roomId: "room-a",
        cameraEnabled: true,
        microphoneEnabled: true,
      });
      const ultimo = new Promise<void>((resolve) =>
        alice.once("media:state", () => resolve()),
      );
      alice.emit("media:state", {
        roomId: "room-a",
        cameraEnabled: false,
        microphoneEnabled: false,
      });
      await ultimo;
      primera.resolver({ uid: "uid-alice" });
      await esperar(30);
      assert.equal(
        harness.app.presence.conexionesEnSala("room-a")[0].cameraEnabled,
        false,
      );
    },
  );

  it(
    "enruta señales solo entre conexiones de la misma sala y anuncia su salida",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      const invitado = harness.connect("guest");
      await Promise.all([alice, bob, invitado].map(conectado));
      await ingresar(alice, "room-a");
      const peers = new Promise<{ peers: { socketId: string }[] }>((resolve) =>
        bob.once("webrtc:peers", resolve),
      );
      await ingresar(bob, "room-a");
      assert.equal((await peers).peers[0].socketId, alice.id);
      await ingresar(invitado, "room-b");
      const recibida = new Promise<unknown>((resolve) =>
        bob.once("webrtc:signal", resolve),
      );
      alice.emit("webrtc:signal", {
        roomId: "room-a",
        targetId: bob.id!,
        signal: { type: "offer", sdp: "oferta" },
      });
      assert.deepEqual(await recibida, {
        roomId: "room-a",
        fromId: alice.id,
        signal: { type: "offer", sdp: "oferta" },
      });
      const errorPar = new Promise<{
        roomId: string;
        targetId: string;
        code: "PEER_LEFT";
      }>((resolve) => alice.once("webrtc:signal-error", resolve));
      const peerNoDisponible = new Promise<{
        roomId: string;
        socketId: string;
      }>((resolve) => alice.once("webrtc:peer-left", resolve));
      let erroresGenerales = 0;
      alice.on("room:error", () => erroresGenerales++);
      alice.emit("webrtc:signal", {
        roomId: "room-a",
        targetId: invitado.id!,
        signal: { type: "candidate", candidate: "x" },
      });
      assert.deepEqual(await errorPar, {
        roomId: "room-a",
        targetId: invitado.id,
        code: "PEER_LEFT",
      });
      assert.deepEqual(await peerNoDisponible, {
        roomId: "room-a",
        socketId: invitado.id,
      });
      assert.equal(erroresGenerales, 0);
      const salida = new Promise<{ socketId: string }>((resolve) =>
        alice.once("webrtc:peer-left", resolve),
      );
      const bobId = bob.id;
      bob.disconnect();
      assert.equal((await salida).socketId, bobId);
    },
  );

  it(
    "entrega la configuración ICE solo después de ingresar y valida sus valores",
    { timeout: 5_000 },
    async () => {
      const iceServers = leerIceServers(
        '[{"urls":"stun:example.org"},{"urls":"turn:example.org","username":"u","credential":"p"}]',
      );
      assert.throws(() => leerIceServers('[{"urls":"turn:example.org"}]'));
      assert.throws(() => leerIceServers('[{"urls":"https://example.org"}]'));
      assert.throws(() => leerIceServers("no json"));
      const harness = await crearHarness({ iceServers });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      const datos = new Promise<{ roomId: string; iceServers: unknown[] }>(
        (resolve) => alice.once("webrtc:ice-servers", resolve),
      );
      await ingresar(alice, "room-a");
      assert.deepEqual(await datos, { roomId: "room-a", iceServers });
    },
  );

  it(
    "descarta señales pendientes si el emisor sale antes de validar su sesión",
    { timeout: 5_000 },
    async () => {
      const verificacion = diferir<{ uid: string; name?: string }>();
      let bloquear = false;
      const harness = await crearHarness({
        verifyIdToken: async (token) => {
          if (bloquear && token === "alice") return verificacion.promesa;
          return {
            uid: token === "alice" ? "uid-alice" : "uid-bob",
            name: token,
          };
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([alice, bob].map(conectado));
      await ingresar(alice, "room-a");
      await ingresar(bob, "room-a");
      let recibidas = 0;
      bob.on("webrtc:signal", () => recibidas++);
      bloquear = true;
      alice.emit("webrtc:signal", {
        roomId: "room-a",
        targetId: bob.id!,
        signal: { type: "answer", sdp: "respuesta" },
      });
      await esperar(20);
      const salida = new Promise<void>((resolve) =>
        alice.once("room:left", () => resolve()),
      );
      alice.emit("room:leave", { roomId: "room-a" });
      await salida;
      verificacion.resolver({ uid: "uid-alice" });
      await esperar(30);
      assert.equal(recibidas, 0);
      const error = await errorDeSala(alice, () =>
        alice.emit("webrtc:signal", {
          roomId: "room-a",
          targetId: bob.id!,
          signal: { type: "candidate", candidate: "x" },
        }),
      );
      assert.equal(error.code, "NOT_IN_ROOM");
    },
  );

  it(
    "descubre cuatro conexiones y reenvía candidatos y respuestas entre pares",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const clientes = ["alice", "alice2", "bob", "guest"].map((token) =>
        harness.connect(token),
      );
      await Promise.all(clientes.map(conectado));
      for (let i = 0; i < clientes.length; i++) {
        const listado = new Promise<{ peers: { socketId: string }[] }>(
          (resolve) => clientes[i].once("webrtc:peers", resolve),
        );
        await ingresar(clientes[i], "room-a");
        assert.equal((await listado).peers.length, i);
      }
      const [primero, segundo, tercero, cuarto] = clientes;
      const candidato = new Promise<unknown>((resolve) =>
        cuarto.once("webrtc:signal", resolve),
      );
      primero.emit("webrtc:signal", {
        roomId: "room-a",
        targetId: cuarto.id!,
        signal: {
          type: "candidate",
          candidate: "candidate:1",
          sdpMid: "0",
          sdpMLineIndex: 0,
        },
      });
      assert.deepEqual(await candidato, {
        roomId: "room-a",
        fromId: primero.id,
        signal: {
          type: "candidate",
          candidate: "candidate:1",
          sdpMid: "0",
          sdpMLineIndex: 0,
        },
      });
      const respuesta = new Promise<unknown>((resolve) =>
        segundo.once("webrtc:signal", resolve),
      );
      tercero.emit("webrtc:signal", {
        roomId: "room-a",
        targetId: segundo.id!,
        signal: { type: "answer", sdp: "respuesta" },
      });
      assert.deepEqual(await respuesta, {
        roomId: "room-a",
        fromId: tercero.id,
        signal: { type: "answer", sdp: "respuesta" },
      });
    },
  );

  it(
    "emite el cambio de nombre solo a los miembros y omite snapshots con el mismo nombre",
    { timeout: 5_000 },
    async (t) => {
      const harness = await nuevoHarness();
      const broadcast = t.mock.method(
        harness.app.io.sockets.adapter,
        "broadcast",
      );
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      const invitado = harness.connect("guest");
      const fueraDeSala: SalaActualizadaPayload[] = [];
      invitado.on("room:updated", (payload) => fueraDeSala.push(payload));
      await Promise.all([alice, bob, invitado].map(conectado));
      await Promise.all([
        ingresar(alice, "room-a"),
        ingresar(bob, "room-a"),
        ingresar(invitado, "room-b"),
      ]);

      const actualizaciones = () =>
        broadcast.mock.calls.filter(
          ({ arguments: [packet] }) => packet.data[0] === "room:updated",
        );
      assert.equal(
        actualizaciones().length,
        0,
        "el snapshot inicial establece el nombre",
      );
      harness.renombrarSala("room-a", "Sala A");
      assert.equal(actualizaciones().length, 0);

      const avisos = Promise.all(
        [alice, bob].map(
          (cliente) =>
            new Promise<SalaActualizadaPayload>((resolve) =>
              cliente.once("room:updated", resolve),
            ),
        ),
      );
      harness.renombrarSala("room-a", "Sala de física");
      harness.renombrarSala("room-a", "Sala de física");
      const esperado = { roomId: "room-a", roomName: "Sala de física" };
      assert.deepEqual(await avisos, [esperado, esperado]);
      await ingresar(invitado, "room-b");
      assert.deepEqual(fueraDeSala, []);
      const [emision] = actualizaciones();
      assert.equal(actualizaciones().length, 1);
      assert.deepEqual(
        emision.arguments[1].rooms,
        new Set(["study-room:room-a"]),
      );
    },
  );

  it("notifica el cierre solo a los miembros y conserva sus otras salas", async (t) => {
    const harness = await nuevoHarness();
    const alice = harness.connect("alice");
    const bob = harness.connect("bob");
    const invitado = harness.connect("guest");
    await Promise.all([alice, bob, invitado].map(conectado));
    await ingresar(alice, "room-a");
    await ingresar(bob, "room-a");
    await ingresar(alice, "room-b");
    await ingresar(invitado, "room-b");
    const aliceId = alice.id!;
    const bobId = bob.id!;
    const broadcast = t.mock.method(
      harness.app.io.sockets.adapter,
      "broadcast",
    );
    const recibidos: string[] = [];
    alice.on("room:deleted", ({ roomId }) => recibidos.push(roomId));
    invitado.on("room:deleted", ({ roomId }) =>
      recibidos.push(`invitado:${roomId}`),
    );
    const avisos = Promise.all([salaEliminada(alice), salaEliminada(bob)]);

    const suscripciones = harness.suscripciones.get("room-a")!;
    assert.equal(suscripciones.length, 1);
    harness.cerrarSala("room-a");
    suscripciones[0].notificar({ activa: true, nombre: "Nombre tardío" });
    suscripciones[0].notificar({ activa: false });
    assert.deepEqual(await avisos, [
      { roomId: "room-a" },
      { roomId: "room-a" },
    ]);
    assert.ok(
      broadcast.mock.calls.every(
        ({ arguments: [packet] }) => packet.data[0] !== "room:updated",
      ),
    );
    assert.equal(suscripciones[0].activa, false);
    assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);
    assert.equal(
      harness.app.io.sockets.adapter.rooms.has("study-room:room-a"),
      false,
    );
    assert.ok(
      harness.app.io.sockets.sockets
        .get(aliceId)
        ?.rooms.has("study-room:room-b"),
    );
    assert.ok(harness.app.io.sockets.sockets.get(bobId)?.connected);

    bob.disconnect();
    bob.connect();
    await conectado(bob);
    const error = await errorDeSala(bob, () =>
      bob.emit("room:join", { roomId: "room-a" }),
    );
    assert.equal(error.code, "ROOM_NOT_FOUND");
    await Promise.all([
      ingresar(alice, "room-b"),
      ingresar(invitado, "room-b"),
    ]);
    assert.deepEqual(recibidos, ["room-a"]);
  });

  it("revierte un ingreso pendiente si se observa el cierre antes de confirmarlo", async (t) => {
    const harness = await nuevoHarness();
    const anfitrion = harness.connect("alice");
    const invitado = harness.connect("guest");
    await Promise.all([conectado(anfitrion), conectado(invitado)]);
    await ingresar(anfitrion, "room-a");

    const ingresoEnCurso = diferir<void>();
    const continuarIngreso = diferir<void>();
    const adapter = harness.app.io.sockets.adapter;
    const addAll = adapter.addAll.bind(adapter);
    const invitadoId = invitado.id;
    t.mock.method(adapter, "addAll", (id: string, rooms: Set<string>) => {
      // Introducir el socket en el canal antes de completar la admisión.
      addAll(id, rooms);
      if (id === invitadoId && rooms.has("study-room:room-a")) {
        ingresoEnCurso.resolver();
        return continuarIngreso.promesa;
      }
    });

    const eventosInvitado: string[] = [];
    invitado.on("room:joined", () => eventosInvitado.push("joined"));
    invitado.on("room:deleted", () => eventosInvitado.push("deleted"));
    const rechazo = errorDeSala(invitado, () =>
      invitado.emit("room:join", { roomId: "room-a" }),
    );
    await ingresoEnCurso.promesa;
    const aviso = salaEliminada(anfitrion);
    harness.cerrarSala("room-a");
    continuarIngreso.resolver();

    assert.equal((await rechazo).code, "ROOM_NOT_FOUND");
    assert.deepEqual(await aviso, { roomId: "room-a" });
    assert.deepEqual(eventosInvitado, []);
    assert.equal(adapter.rooms.has("study-room:room-a"), false);
    assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);
  });

  it("observa la sala desde el primer ingreso pendiente y libera el listener al desconectar", async () => {
    const consultaEnCurso = diferir<void>();
    const consulta =
      diferir<Awaited<ReturnType<RealtimeDependencies["getRoom"]>>>();
    const harness = await crearHarness({
      getRoom() {
        consultaEnCurso.resolver();
        return consulta.promesa;
      },
    });
    harnesses.add(harness);
    const alice = harness.connect("alice");
    await conectado(alice);
    const socket = harness.app.io.sockets.sockets.get(alice.id!)!;
    alice.emit("room:join", { roomId: "room-a" });
    await consultaEnCurso.promesa;

    const suscripciones = harness.suscripciones.get("room-a")!;
    assert.equal(suscripciones.length, 1);
    assert.equal(suscripciones[0].activa, true);
    assert.equal(harness.app.presence.tieneUsuarios("room-a"), false);
    const desconectado = new Promise((resolve) =>
      socket.once("disconnect", resolve),
    );
    alice.disconnect();
    await desconectado;
    assert.equal(suscripciones[0].activa, false);
    consulta.resolver(salas.get("room-a")!);
  });

  it("deduplica, limita y cancela admisiones al vencer su plazo", async (t) => {
    const consulta =
      diferir<Awaited<ReturnType<RealtimeDependencies["getRoom"]>>>();
    const getRoom = t.mock.fn(() => consulta.promesa);
    const activos = new Set<string>();
    const harness = await crearHarness({
      getRoom,
      watchRoom(roomId) {
        activos.add(roomId);
        return () => {
          activos.delete(roomId);
        };
      },
    });
    harnesses.add(harness);
    const alice = harness.connect("alice");
    await conectado(alice);
    t.mock.timers.enable({ apis: ["setTimeout"] });

    alice.emit("room:join", { roomId: "room-a" });
    alice.emit("room:join", { roomId: "room-a" });
    for (let i = 1; i < 8; i++)
      alice.emit("room:join", { roomId: `pendiente-${i}` });
    const limite = await errorDeSala(alice, () =>
      alice.emit("room:join", { roomId: "exceso" }),
    );
    assert.equal(limite.code, "TOO_MANY_PENDING_JOINS");
    assert.equal(getRoom.mock.callCount(), 8);
    assert.equal(activos.size, 8);
    assert.equal(
      harness.app.io.sockets.sockets
        .get(alice.id!)
        ?.listenerCount("disconnect"),
      1,
    );

    const vencidos = diferir<void>();
    const errores: string[] = [];
    alice.on("room:error", ({ code }) => {
      errores.push(code);
      if (errores.length === 8) vencidos.resolver();
    });
    t.mock.timers.tick(5_000);
    await vencidos.promesa;
    t.mock.timers.reset();
    assert.deepEqual(errores, Array(8).fill("ROOM_JOIN_TIMEOUT"));
    assert.equal(activos.size, 0);

    const confirmaciones: string[] = [];
    alice.on("room:joined", ({ roomId }) => confirmaciones.push(roomId));
    consulta.resolver(salas.get("room-a")!);
    await ingresar(alice, "room-a");
    assert.deepEqual(confirmaciones, ["room-a"]);
    assert.equal(getRoom.mock.callCount(), 9);
  });

  it(
    "retiene los ocho cupos hasta que Auth termina, aunque el ingreso venza",
    { timeout: 5_000 },
    async (t) => {
      const identidad = { uid: "uid-alice", name: "Alice" };
      const verificaciones = Array.from({ length: 9 }, () =>
        diferir<typeof identidad>(),
      );
      const novenaIniciada = diferir<void>();
      let siguiente = 0;
      let retenerAuth = false;
      const verifyIdToken = t.mock.fn(async () => {
        if (!retenerAuth) return identidad;
        const verificacion = verificaciones[siguiente++];
        if (siguiente === 9) novenaIniciada.resolver();
        return verificacion ? verificacion.promesa : identidad;
      });
      const getRoom = t.mock.fn(
        async (roomId: string) => salas.get(roomId) ?? null,
      );
      const harness = await crearHarness({ verifyIdToken, getRoom });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      const socket = harness.app.io.sockets.sockets.get(alice.id!)!;
      const emitir = t.mock.method(socket, "emit");
      retenerAuth = true;
      t.mock.timers.enable({ apis: ["setTimeout"] });

      const ids = Array.from({ length: 8 }, (_, i) => `auth-pendiente-${i}`);
      for (const roomId of ids) alice.emit("room:join", { roomId });
      const intentar = (roomId: string) =>
        errorDeSala(alice, () => alice.emit("room:join", { roomId }));
      assert.equal((await intentar("exceso")).code, "TOO_MANY_PENDING_JOINS");
      assert.equal(verifyIdToken.mock.callCount(), 9); // Handshake y ocho admisiones.

      const vencidos = diferir<void>();
      const salasVencidas: string[] = [];
      alice.on("room:error", ({ code, roomId }) => {
        if (code !== "ROOM_JOIN_TIMEOUT") return;
        assert.ok(roomId);
        salasVencidas.push(roomId);
        if (salasVencidas.length === 8) vencidos.resolver();
      });
      t.mock.timers.tick(4_999);
      assert.equal(emitir.mock.callCount(), 1);
      t.mock.timers.tick(1);
      await vencidos.promesa;
      assert.deepEqual(salasVencidas, ids);
      assert.equal((await intentar("exceso")).code, "TOO_MANY_PENDING_JOINS");
      assert.equal((await intentar(ids[0])).code, "TOO_MANY_PENDING_JOINS");
      assert.equal(verifyIdToken.mock.callCount(), 9);

      const respuestasAntesDeTerminarAuth = emitir.mock.callCount();
      verificaciones[0].resolver(identidad);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(emitir.mock.callCount(), respuestasAntesDeTerminarAuth);
      alice.emit("room:join", { roomId: ids[0] });
      await novenaIniciada.promesa;
      assert.equal((await intentar("exceso")).code, "TOO_MANY_PENDING_JOINS");
      assert.equal(verifyIdToken.mock.callCount(), 10);

      const respuestasAntesDelFallo = emitir.mock.callCount();
      verificaciones[1].rechazar(
        Object.assign(new Error("Token revocado"), {
          code: "auth/id-token-revoked",
        }),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(emitir.mock.callCount(), respuestasAntesDelFallo);
      assert.equal(getRoom.mock.callCount(), 0);
      assert.equal(harness.suscripciones.size, 0);
      assert.deepEqual([...socket.rooms], [socket.id]);
      for (const roomId of ids)
        assert.equal(harness.app.presence.tieneUsuarios(roomId), false);

      assert.equal((await ingresar(alice, "room-a")).roomId, "room-a");
      assert.equal(getRoom.mock.callCount(), 1);
      assert.equal(harness.suscripciones.size, 1);
      assert.ok(socket.rooms.has("study-room:room-a"));

      t.mock.timers.reset();
      const desconectado = new Promise<void>((resolve) =>
        socket.once("disconnect", () => resolve()),
      );
      alice.disconnect();
      await desconectado;
      for (const verificacion of verificaciones.slice(2))
        verificacion.resolver(identidad);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(getRoom.mock.callCount(), 1);
      assert.equal(harness.suscripciones.get("room-a")?.[0].activa, false);
    },
  );

  it(
    "cancela el ingreso al desconectar durante Auth sin emitir un resultado tardío",
    { timeout: 5_000 },
    async (t) => {
      const identidad = { uid: "uid-alice", name: "Alice" };
      const authIniciada = diferir<void>();
      const authPendiente = diferir<typeof identidad>();
      let retenerAuth = false;
      const getRoom = t.mock.fn(
        async (roomId: string) => salas.get(roomId) ?? null,
      );
      const harness = await crearHarness({
        getRoom,
        async verifyIdToken() {
          if (!retenerAuth) return identidad;
          authIniciada.resolver();
          return authPendiente.promesa;
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      const socket = harness.app.io.sockets.sockets.get(alice.id!)!;
      const emitir = t.mock.method(socket, "emit");
      retenerAuth = true;
      t.mock.timers.enable({ apis: ["setTimeout"] });

      alice.emit("room:join", { roomId: "room-a" });
      await authIniciada.promesa;
      const desconectado = new Promise<void>((resolve) =>
        alice.once("disconnect", () => resolve()),
      );
      socket.disconnect();
      t.mock.timers.tick(5_000);
      t.mock.timers.reset();
      await desconectado;
      assert.equal(emitir.mock.callCount(), 0);
      authPendiente.resolver(identidad);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(emitir.mock.callCount(), 0);
      assert.equal(getRoom.mock.callCount(), 0);
      assert.equal(harness.suscripciones.size, 0);
      assert.equal(harness.app.presence.tieneUsuarios("room-a"), false);
      assert.equal(socket.rooms.size, 0);
    },
  );

  it("rechaza escrituras durante el cierre aunque el snapshot todavía no llegó", async () => {
    const harness = await nuevoHarness();
    const alice = harness.connect("alice");
    await conectado(alice);
    await ingresar(alice, "room-a");
    harness.cerrarSala("room-a", false);
    const aviso = salaEliminada(alice);
    const error = await errorDeSala(alice, () => {
      alice.emit("message:send", {
        roomId: "room-a",
        content: "Mensaje tardío",
      });
    });
    assert.equal(error.code, "ROOM_NOT_FOUND");
    assert.deepEqual(await aviso, { roomId: "room-a" });
    assert.deepEqual(harness.messages, []);
  });

  it("suprime la emisión de un mensaje cuyo guardado se resolvió después de observar el cierre", async (t) => {
    const guardadoEnCurso =
      diferir<Parameters<RealtimeDependencies["saveMessage"]>[0]>();
    const terminarGuardado = diferir<MensajePersistido>();
    const harness = await crearHarness({
      saveMessage(input) {
        guardadoEnCurso.resolver(input);
        return terminarGuardado.promesa;
      },
    });
    harnesses.add(harness);
    const alice = harness.connect("alice");
    await conectado(alice);
    await ingresar(alice, "room-a");
    const broadcast = t.mock.method(
      harness.app.io.sockets.adapter,
      "broadcast",
    );
    const mensajesRecibidos: MensajeNuevoPayload[] = [];
    alice.on("message:new", (mensaje) => mensajesRecibidos.push(mensaje));
    alice.emit("message:send", { roomId: "room-a", content: "Hola" });
    const input = await guardadoEnCurso.promesa;
    const aviso = salaEliminada(alice);
    harness.cerrarSala("room-a");
    await aviso;

    terminarGuardado.resolver({
      ...input,
      id: "uno",
      createdAt: new Date().toISOString(),
    });
    await ingresar(alice, "room-b");
    assert.deepEqual(mensajesRecibidos, []);
    assert.ok(
      broadcast.mock.calls.every(
        ({ arguments: [packet] }) => packet.data[0] !== "message:new",
      ),
    );
  });

  it("publica un mensaje persistido si la sala quedó vacía y volvió a tener miembros durante el envío", async () => {
    const guardadoEnCurso =
      diferir<Parameters<RealtimeDependencies["saveMessage"]>[0]>();
    const terminarGuardado = diferir<MensajePersistido>();
    const harness = await crearHarness({
      saveMessage(input) {
        guardadoEnCurso.resolver(input);
        return terminarGuardado.promesa;
      },
    });
    harnesses.add(harness);
    const alice = harness.connect("alice");
    const bob = harness.connect("bob");
    await Promise.all([conectado(alice), conectado(bob)]);
    await ingresar(alice, "room-a");
    alice.emit("message:send", { roomId: "room-a", content: "Sigue activa" });
    const input = await guardadoEnCurso.promesa;
    const salida = new Promise((resolve) => alice.once("room:left", resolve));
    alice.emit("room:leave", { roomId: "room-a" });
    await salida;

    const suscripciones = harness.suscripciones.get("room-a")!;
    assert.equal(suscripciones[0].activa, true);
    await ingresar(bob, "room-a");
    const recibido = new Promise<MensajeNuevoPayload>((resolve) =>
      bob.once("message:new", resolve),
    );
    terminarGuardado.resolver({
      ...input,
      id: "uno",
      createdAt: new Date().toISOString(),
    });
    assert.equal((await recibido).id, "uno");
    const salidaFinal = new Promise((resolve) =>
      bob.once("room:left", resolve),
    );
    bob.emit("room:leave", { roomId: "room-a" });
    await salidaFinal;
    assert.equal(suscripciones.length, 1);
    assert.equal(suscripciones[0].activa, false);
  });

  it("confirma una salida exitosa que coincide con el cierre de la sala", async (t) => {
    const harness = await nuevoHarness();
    const alice = harness.connect("alice");
    await conectado(alice);
    await ingresar(alice, "room-a");
    const salidaEnCurso = diferir<void>();
    const terminarSalida = diferir<void>();
    const adapter = harness.app.io.sockets.adapter;
    const del = adapter.del.bind(adapter);
    t.mock.method(adapter, "del", (id: string, canal: string) => {
      del(id, canal);
      if (canal === "study-room:room-a") {
        salidaEnCurso.resolver();
        return terminarSalida.promesa;
      }
    });
    const salida = new Promise((resolve) => alice.once("room:left", resolve));
    alice.emit("room:leave", { roomId: "room-a" });
    await salidaEnCurso.promesa;
    harness.cerrarSala("room-a");
    terminarSalida.resolver();
    assert.deepEqual(await salida, { roomId: "room-a" });
    assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);
  });

  it("rechaza mensajes de un socket que conservó su conexión tras eliminar el perfil", async () => {
    const harness = await crearHarness({
      async saveMessage() {
        throw new PerfilEmisorNoEncontradoError();
      },
    });
    harnesses.add(harness);
    const alice = harness.connect("alice");
    await conectado(alice);
    await ingresar(alice, "room-a");
    const error = await errorDeSala(alice, () => {
      alice.emit("message:send", {
        roomId: "room-a",
        content: "Cuenta eliminada",
      });
    });
    assert.equal(error.code, "ACCOUNT_NOT_AVAILABLE");
    assert.deepEqual(harness.messages, []);
  });

  it(
    "recupera un listener fallido, detecta renombres durante el reintento e ignora callbacks obsoletos",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      const suscripciones = harness.suscripciones.get("room-a")!;
      const anterior = suscripciones[0];
      const actualizacion = new Promise<SalaActualizadaPayload>((resolve) =>
        alice.once("room:updated", resolve),
      );
      anterior.fallar(new Error("Listener fallido simulado"));
      anterior.notificar({ activa: true, nombre: "Nombre obsoleto" });
      anterior.notificar({ activa: false });
      assert.equal(anterior.activa, false);
      assert.equal(harness.app.presence.usuariosEnSala("room-a").length, 1);

      harness.renombrarSala("room-a", "Nuevo nombre durante el reintento");
      assert.deepEqual(await actualizacion, {
        roomId: "room-a",
        roomName: "Nuevo nombre durante el reintento",
      });
      assert.equal(suscripciones.length, 2);

      suscripciones[1].fallar(new Error("Segundo fallo simulado del listener"));
      const aviso = salaEliminada(alice);
      harness.cerrarSala("room-a", false);
      assert.deepEqual(await aviso, { roomId: "room-a" });
      assert.equal(suscripciones.length, 3);
      assert.equal(suscripciones[1].activa, false);
      assert.equal(suscripciones[2].activa, false);
      assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);
    },
  );

  it("cancela el reintento del listener si sale el último miembro", async () => {
    const harness = await nuevoHarness();
    const alice = harness.connect("alice");
    await conectado(alice);
    await ingresar(alice, "room-a");
    const suscripciones = harness.suscripciones.get("room-a")!;
    suscripciones[0].fallar(new Error("Listener fallido simulado"));
    const salida = new Promise((resolve) => alice.once("room:left", resolve));
    alice.emit("room:leave", { roomId: "room-a" });
    await salida;
    await esperar(150);
    assert.equal(suscripciones.length, 1);
    assert.equal(suscripciones[0].activa, false);
  });

  it("verifica vigencia con Firebase y distingue credenciales inválidas de una falla de Auth", async (t) => {
    const appFicticia = { name: "demo-test" } as firebaseApp.App;
    t.mock.getter(firebaseApp, "getApps", () => () => [appFicticia]);
    t.mock.getter(firebaseApp, "getApp", () => () => appFicticia);
    const verifyIdToken = t.mock.fn(async (token: string, vigente: boolean) => {
      assert.equal(vigente, true);
      if (token === "alice") return { uid: "uid-alice", name: "Alice" };
      if (token === "certificados") {
        throw Object.assign(
          new Error("Error fetching public keys for Google certs:"),
          {
            code: "auth/argument-error",
          },
        );
      }
      throw Object.assign(new Error("Error de Auth simulado"), { code: token });
    });
    t.mock.method(firebaseAuth, "getAuth", () => ({ verifyIdToken }));
    const harness = await crearHarness({
      verifyIdToken: verificarTokenFirebase,
    });
    harnesses.add(harness);

    for (const [token, esperado] of [
      [undefined, "AUTH_REQUIRED"],
      ["auth/invalid-argument", "INVALID_TOKEN"],
      ["auth/id-token-expired", "INVALID_TOKEN"],
      ["auth/id-token-revoked", "INVALID_TOKEN"],
      ["auth/user-disabled", "INVALID_TOKEN"],
      ["auth/user-not-found", "INVALID_TOKEN"],
      ["certificados", "AUTH_UNAVAILABLE"],
      ["auth/internal-error", "AUTH_UNAVAILABLE"],
    ]) {
      const cliente = harness.connect(token);
      const error = await new Promise<Error>((resolve) =>
        cliente.once("connect_error", resolve),
      );
      assert.equal(error.message, esperado);
    }
    assert.equal(verifyIdToken.mock.callCount(), 7);

    const valido = harness.connect("alice");
    await conectado(valido);
    assert.equal(valido.connected, true);
  });

  it("permite el ingreso invitado a una sala existente y rechaza una inexistente", async () => {
    const harness = await nuevoHarness();
    const cliente = harness.connect("guest");
    await conectado(cliente);

    const sala = await ingresar(cliente, "  room-a  ");
    assert.equal(sala.roomId, "room-a");
    assert.equal(sala.roomName, "Sala A");
    assert.deepEqual(sala.onlineUsers, [
      { uid: "uid-guest", displayName: "Guest", avatar: "avatar-1" },
    ]);
    assert.deepEqual(await ingresar(cliente, "room-a"), sala);
    assert.equal(harness.suscripciones.get("room-a")?.length, 1);

    const error = await errorDeSala(cliente, () =>
      cliente.emit("room:join", { roomId: "missing-room" }),
    );
    assert.equal(error.code, "ROOM_NOT_FOUND");
  });

  it("revalida la sesión de un socket conectado antes de consultar o admitirlo en otra sala", async (t) => {
    let fallo: string | undefined;
    const getRoom = t.mock.fn(
      async (roomId: string) => salas.get(roomId) ?? null,
    );
    const harness = await crearHarness({
      getRoom,
      async verifyIdToken() {
        if (fallo)
          throw Object.assign(new Error("Fallo de Auth simulado"), {
            code: fallo,
          });
        return { uid: "uid-guest", name: "Guest" };
      },
    });
    harnesses.add(harness);
    const cliente = harness.connect("guest");
    await conectado(cliente);
    await ingresar(cliente, "room-a");

    for (const [codigo, esperado] of [
      ["auth/user-not-found", "INVALID_TOKEN"],
      ["auth/id-token-revoked", "INVALID_TOKEN"],
      ["auth/id-token-expired", "INVALID_TOKEN"],
      ["auth/user-disabled", "INVALID_TOKEN"],
      ["auth/internal-error", "AUTH_UNAVAILABLE"],
    ]) {
      fallo = codigo;
      const error = await errorDeSala(cliente, () =>
        cliente.emit("room:join", { roomId: "room-b" }),
      );
      assert.equal(error.code, esperado);
      assert.equal(error.roomId, "room-b");
    }
    assert.equal(getRoom.mock.callCount(), 1);
    assert.equal(harness.suscripciones.has("room-b"), false);
    assert.deepEqual(harness.app.presence.usuariosEnSala("room-b"), []);

    fallo = undefined;
    assert.equal((await ingresar(cliente, "room-b")).roomId, "room-b");
  });

  it("rechaza IDs inválidos antes de abrir suscripciones o consultar Firestore", async (t) => {
    const getRoom = t.mock.fn(async () => null);
    const harness = await crearHarness({ getRoom });
    harnesses.add(harness);
    const cliente = harness.connect("guest");
    await conectado(cliente);

    for (const roomId of [
      "",
      "  ",
      42 as unknown as string,
      "a/b",
      ".",
      "..",
      "__reserved__",
      "a\u0000b",
      "a\nb",
      "a\u007fb",
      "a".repeat(129),
    ]) {
      const error = await errorDeSala(cliente, () =>
        cliente.emit("room:join", { roomId }),
      );
      assert.equal(error.code, "INVALID_ROOM_ID");
      assert.equal(error.roomId, undefined);
    }
    assert.equal(getRoom.mock.callCount(), 0);
    assert.equal(harness.suscripciones.size, 0);
  });

  it("un ingreso rechazado conserva el canal privado aunque coincida con el ID solicitado", async () => {
    const harness = await nuevoHarness();
    const cliente = harness.connect("guest");
    await conectado(cliente);
    const idPropio = cliente.id!;
    const { rooms } = harness.app.io.sockets.adapter;
    assert.ok(rooms.get(idPropio)?.has(idPropio));

    const error = await errorDeSala(cliente, () =>
      cliente.emit("room:join", { roomId: idPropio }),
    );
    assert.equal(error.code, "ROOM_NOT_FOUND");
    assert.ok(rooms.get(idPropio)?.has(idPropio));
  });

  it("rechaza mensajes de sockets fuera de la sala y contenido inválido", async () => {
    const harness = await nuevoHarness();
    const cliente = harness.connect("alice");
    await conectado(cliente);

    const fueraDeSala = await errorDeSala(cliente, () =>
      cliente.emit("message:send", {
        roomId: "room-a",
        content: "no autorizado",
      }),
    );
    assert.equal(fueraDeSala.code, "NOT_IN_ROOM");
    assert.equal(harness.messages.length, 0);

    await ingresar(cliente, "room-a");
    const vacio = await errorDeSala(cliente, () =>
      cliente.emit("message:send", { roomId: "room-a", content: "  " }),
    );
    assert.equal(vacio.code, "INVALID_CONTENT");

    const largo = await errorDeSala(cliente, () =>
      cliente.emit("message:send", {
        roomId: "room-a",
        content: "x".repeat(2001),
      }),
    );
    assert.equal(largo.code, "INVALID_CONTENT");
    assert.equal(harness.messages.length, 0);
  });

  it("revalida al emisor antes de guardar y distingue una sesión inválida de una falla de Auth", async () => {
    let fallo: string | undefined;
    const harness = await crearHarness({
      async verifyIdToken() {
        if (fallo)
          throw Object.assign(new Error("Fallo de Auth simulado"), {
            code: fallo,
          });
        return { uid: "uid-alice", name: "Alice" };
      },
    });
    harnesses.add(harness);
    const alice = harness.connect("alice");
    await conectado(alice);
    await ingresar(alice, "room-a");

    for (const [codigo, esperado] of [
      ["auth/id-token-revoked", "INVALID_TOKEN"],
      ["auth/id-token-expired", "INVALID_TOKEN"],
      ["auth/user-disabled", "INVALID_TOKEN"],
      ["auth/user-not-found", "INVALID_TOKEN"],
      ["auth/internal-error", "AUTH_UNAVAILABLE"],
    ]) {
      fallo = codigo;
      const error = await errorDeSala(alice, () => {
        alice.emit("message:send", { roomId: "room-a", content: "No guardar" });
      });
      assert.equal(error.code, esperado);
      assert.equal(error.roomId, "room-a");
    }
    assert.deepEqual(harness.messages, []);

    fallo = undefined;
    const recibido = new Promise<MensajeNuevoPayload>((resolve) =>
      alice.once("message:new", resolve),
    );
    alice.emit("message:send", { roomId: "room-a", content: "Guardar" });
    assert.deepEqual(await recibido, harness.messages[0]);
    assert.equal(harness.messages.length, 1);
  });

  it(
    "descarta un envío pendiente de Auth si el mismo socket sale y vuelve a ingresar",
    { timeout: 5_000 },
    async (t) => {
      const authIniciada = diferir<void>();
      const authPendiente = diferir<{ uid: string }>();
      let pausarSiguienteAuth = false;
      const saveMessage = t.mock.fn(
        async (input: Parameters<RealtimeDependencies["saveMessage"]>[0]) => ({
          ...input,
          id: "mensaje-nuevo",
          createdAt: "2026-11-26T12:00:00.000Z",
        }),
      );
      const harness = await crearHarness({
        async verifyIdToken(token) {
          if (!pausarSiguienteAuth) return { uid: token };
          pausarSiguienteAuth = false;
          authIniciada.resolver();
          return authPendiente.promesa;
        },
        saveMessage,
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      const bob = harness.connect("bob");
      await Promise.all([conectado(alice), conectado(bob)]);
      await Promise.all([ingresar(alice, "room-a"), ingresar(bob, "room-a")]);

      const socketId = alice.id!;
      const socket = harness.app.io.sockets.sockets.get(socketId)!;
      const { presence, io } = harness.app;
      const membresiaOriginal = presence.obtenerMembresia(
        "room-a",
        socketId,
        "alice",
      );
      assert.ok(membresiaOriginal);
      const suscripciones = harness.suscripciones.get("room-a")!;
      const broadcast = t.mock.method(io.sockets.adapter, "broadcast");
      const emitir = t.mock.method(socket, "emit");

      pausarSiguienteAuth = true;
      alice.emit("message:send", {
        roomId: "room-a",
        content: "Envío anterior",
      });
      await authIniciada.promesa;
      const salida = new Promise<void>((resolve) =>
        alice.once("room:left", () => resolve()),
      );
      alice.emit("room:leave", { roomId: "room-a" });
      await salida;
      assert.equal(
        presence.obtenerMembresia("room-a", socketId, "alice"),
        undefined,
      );
      assert.deepEqual(
        presence.usuariosEnSala("room-a").map(({ uid }) => uid),
        ["bob"],
      );
      await ingresar(alice, "room-a");
      assert.equal(alice.id, socketId);
      assert.ok(presence.obtenerMembresia("room-a", socketId, "alice"));
      assert.notEqual(
        presence.obtenerMembresia("room-a", socketId, "alice"),
        membresiaOriginal,
      );
      assert.equal(suscripciones.length, 1);
      assert.equal(suscripciones[0].activa, true);

      const emisiones = emitir.mock.callCount();
      const difusiones = broadcast.mock.callCount();
      authPendiente.resolver({ uid: "alice" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(saveMessage.mock.callCount(), 0);
      assert.equal(emitir.mock.callCount(), emisiones);
      assert.equal(broadcast.mock.callCount(), difusiones);

      const recibido = new Promise<MensajeNuevoPayload>((resolve) =>
        bob.once("message:new", resolve),
      );
      alice.emit("message:send", { roomId: "room-a", content: "Envío nuevo" });
      assert.equal((await recibido).content, "Envío nuevo");
      assert.equal(saveMessage.mock.callCount(), 1);
    },
  );

  it(
    "conserva la membresía y el envío pendiente si el socket repite room:join",
    { timeout: 5_000 },
    async () => {
      const identidad = { uid: "alice" };
      const authIniciada = diferir<void>();
      const authPendiente = diferir<typeof identidad>();
      let pausarSiguienteAuth = false;
      const harness = await crearHarness({
        async verifyIdToken() {
          if (!pausarSiguienteAuth) return identidad;
          pausarSiguienteAuth = false;
          authIniciada.resolver();
          return authPendiente.promesa;
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      const { presence } = harness.app;
      const membresia = presence.obtenerMembresia("room-a", alice.id!, "alice");
      assert.ok(membresia);

      pausarSiguienteAuth = true;
      const recibido = new Promise<MensajeNuevoPayload>((resolve) =>
        alice.once("message:new", resolve),
      );
      alice.emit("message:send", {
        roomId: "room-a",
        content: "Envío vigente",
      });
      await authIniciada.promesa;
      await ingresar(alice, "room-a");
      assert.equal(
        presence.obtenerMembresia("room-a", alice.id!, "alice"),
        membresia,
      );
      assert.equal(harness.suscripciones.get("room-a")?.length, 1);
      authPendiente.resolver(identidad);
      assert.equal((await recibido).content, "Envío vigente");
      assert.equal(harness.messages.length, 1);
    },
  );

  it(
    "acota los envíos durante Auth y descarta los que siguen pendientes al desconectar",
    { timeout: 5_000 },
    async (t) => {
      const identidad = { uid: "uid-alice" };
      const primera = diferir<typeof identidad>();
      const restantes = diferir<typeof identidad>();
      let retenerAuth = false;
      let pendientes = 0;
      const verifyIdToken = t.mock.fn(async () => {
        if (!retenerAuth) return identidad;
        return ++pendientes === 1 ? primera.promesa : restantes.promesa;
      });
      const harness = await crearHarness({ verifyIdToken });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      const socket = harness.app.io.sockets.sockets.get(alice.id!)!;
      retenerAuth = true;
      const enviar = (content: string) =>
        alice.emit("message:send", { roomId: "room-a", content });

      for (let i = 0; i < 8; i++) enviar(`Mensaje ${i}`);
      assert.equal(
        (await errorDeSala(alice, () => enviar("Exceso"))).code,
        "TOO_MANY_PENDING_MESSAGES",
      );
      assert.equal(verifyIdToken.mock.callCount(), 10); // Handshake, ingreso y ocho envíos.
      assert.deepEqual(harness.messages, []);

      const recibido = new Promise<MensajeNuevoPayload>((resolve) =>
        alice.once("message:new", resolve),
      );
      primera.resolver(identidad);
      assert.equal((await recibido).content, "Mensaje 0");
      retenerAuth = false;
      const nuevo = new Promise<MensajeNuevoPayload>((resolve) =>
        alice.once("message:new", resolve),
      );
      enviar("Cupo liberado");
      assert.equal((await nuevo).content, "Cupo liberado");

      const desconectado = new Promise<void>((resolve) =>
        socket.once("disconnect", () => resolve()),
      );
      alice.disconnect();
      await desconectado;
      restantes.resolver(identidad);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(
        harness.messages.map(({ content }) => content),
        ["Mensaje 0", "Cupo liberado"],
      );
      assert.equal(
        harness.app.presence.obtenerMembresia(
          "room-a",
          socket.id,
          identidad.uid,
        ),
        undefined,
      );
      assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);
      assert.equal(harness.suscripciones.get("room-a")?.[0].activa, false);
    },
  );

  it(
    "rechaza un envío si la sala se cierra mientras Auth comprueba al emisor",
    { timeout: 5_000 },
    async () => {
      const identidad = { uid: "uid-alice" };
      const iniciada = diferir<void>();
      const verificacion = diferir<typeof identidad>();
      let retenerAuth = false;
      const harness = await crearHarness({
        async verifyIdToken() {
          if (!retenerAuth) return identidad;
          iniciada.resolver();
          return verificacion.promesa;
        },
      });
      harnesses.add(harness);
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      retenerAuth = true;
      const aviso = salaEliminada(alice);
      const rechazo = errorDeSala(alice, () => {
        alice.emit("message:send", { roomId: "room-a", content: "No guardar" });
      });
      await iniciada.promesa;
      harness.cerrarSala("room-a");
      assert.deepEqual(await aviso, { roomId: "room-a" });
      assert.equal(
        harness.app.presence.obtenerMembresia(
          "room-a",
          alice.id!,
          identidad.uid,
        ),
        undefined,
      );
      assert.equal(harness.suscripciones.get("room-a")?.[0].activa, false);
      verificacion.resolver(identidad);
      assert.equal((await rechazo).code, "ROOM_NOT_FOUND");
      assert.deepEqual(harness.messages, []);
    },
  );

  it(
    "reconecta con otro token, exige reingresar y rechaza una sala cerrada durante la desconexión",
    { timeout: 5_000 },
    async () => {
      const harness = await nuevoHarness();
      const alice = harness.connect("alice");
      await conectado(alice);
      await ingresar(alice, "room-a");
      const anterior = alice.id!;
      const socket = harness.app.io.sockets.sockets.get(anterior)!;
      const desconectado = new Promise<void>((resolve) =>
        socket.once("disconnect", () => resolve()),
      );
      alice.disconnect();
      await desconectado;
      assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);

      alice.auth = { token: "alice2" };
      alice.connect();
      await conectado(alice);
      assert.notEqual(alice.id, anterior);
      const sinIngreso = await errorDeSala(alice, () => {
        alice.emit("message:send", {
          roomId: "room-a",
          content: "Antes de reingresar",
        });
      });
      assert.equal(sinIngreso.code, "NOT_IN_ROOM");
      assert.deepEqual((await ingresar(alice, "room-a")).onlineUsers, [
        { uid: "uid-alice", displayName: "Alice", avatar: "avatar-1" },
      ]);
      const recibido = new Promise<MensajeNuevoPayload>((resolve) =>
        alice.once("message:new", resolve),
      );
      alice.emit("message:send", {
        roomId: "room-a",
        content: "Después de reingresar",
      });
      assert.equal((await recibido).content, "Después de reingresar");

      const segundoSocket = harness.app.io.sockets.sockets.get(alice.id!)!;
      const segundaSalida = new Promise<void>((resolve) =>
        segundoSocket.once("disconnect", () => resolve()),
      );
      alice.disconnect();
      await segundaSalida;
      harness.cerrarSala("room-a");
      alice.connect();
      await conectado(alice);
      const cerrada = await errorDeSala(alice, () =>
        alice.emit("room:join", { roomId: "room-a" }),
      );
      assert.equal(cerrada.code, "ROOM_NOT_FOUND");
      assert.deepEqual(harness.app.presence.usuariosEnSala("room-a"), []);
    },
  );

  it(
    "persiste antes de emitir y distribuye solo dentro de la sala",
    { timeout: 5_000 },
    async (t) => {
      const guardadoEnCurso =
        diferir<Parameters<RealtimeDependencies["saveMessage"]>[0]>();
      const terminarGuardado = diferir<MensajePersistido>();
      const harness = await crearHarness({
        saveMessage(input) {
          guardadoEnCurso.resolver(input);
          return terminarGuardado.promesa;
        },
      });
      harnesses.add(harness);
      const emisor = harness.connect("alice");
      const colega = harness.connect("bob");
      const otraSala = harness.connect("guest");
      await Promise.all([
        conectado(emisor),
        conectado(colega),
        conectado(otraSala),
      ]);
      await Promise.all([
        ingresar(emisor, "room-a"),
        ingresar(colega, "room-a"),
        ingresar(otraSala, "room-b"),
      ]);

      const eventos = [emisor, colega].map(
        (cliente) =>
          new Promise<MensajeNuevoPayload>((resolve) =>
            cliente.once("message:new", resolve),
          ),
      );
      const adapter = harness.app.io.sockets.adapter;
      const broadcast = t.mock.method(adapter, "broadcast");
      const emisiones = () =>
        broadcast.mock.calls.filter(
          ({ arguments: [packet] }) => packet.data[0] === "message:new",
        );

      const solicitud = {
        roomId: "room-a",
        content: " Hola ",
        senderUid: "uid-bob",
        senderName: "Bob",
      };
      emisor.emit("message:send", solicitud);
      const input = await guardadoEnCurso.promesa;
      assert.deepEqual(input, {
        roomId: "room-a",
        senderUid: "uid-alice",
        senderName: "Alice",
        content: "Hola",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(emisiones().length, 0);

      const persistido = {
        ...input,
        id: "mensaje-guardado",
        createdAt: "2026-11-26T12:00:00.000Z",
      };
      terminarGuardado.resolver(persistido);
      assert.deepEqual(await Promise.all(eventos), [persistido, persistido]);
      assert.equal(emisiones().length, 1);
      assert.deepEqual(
        emisiones()[0].arguments[1].rooms,
        new Set(["study-room:room-a"]),
      );
      assert.equal(
        adapter.rooms.get("study-room:room-a")?.has(otraSala.id!),
        false,
      );
    },
  );

  it("mantiene presencia hasta que se desconecta el último socket de un usuario", async () => {
    const harness = await nuevoHarness();
    const observador = harness.connect("bob");
    const alice = harness.connect("alice");
    const aliceSegundaConexion = harness.connect("alice2");
    await Promise.all([
      conectado(observador),
      conectado(alice),
      conectado(aliceSegundaConexion),
    ]);
    await ingresar(observador, "room-a");

    const online = presencia(observador, "uid-alice", "online");
    await ingresar(alice, "room-a");
    await online;

    const sinCambio = new Promise<boolean>((resolve) => {
      const listener = (payload: PresenceUpdatePayload) => {
        if (payload.uid === "uid-alice") resolve(true);
      };
      observador.once("presence:update", listener);
      setTimeout(() => {
        observador.off("presence:update", listener);
        resolve(false);
      }, 100);
    });
    await ingresar(aliceSegundaConexion, "room-a");
    assert.equal(await sinCambio, false);

    const offline = presencia(observador, "uid-alice", "offline");
    alice.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 100));
    aliceSegundaConexion.disconnect();
    assert.equal((await offline).status, "offline");
  });

  it(
    "no anuncia un mensaje cuando falla su persistencia",
    { timeout: 5_000 },
    async (t) => {
      const guardadoEnCurso = diferir<void>();
      const terminarGuardado = diferir<MensajePersistido>();
      const harness = await crearHarness({
        saveMessage() {
          guardadoEnCurso.resolver();
          return terminarGuardado.promesa;
        },
      });
      harnesses.add(harness);
      const emisor = harness.connect("alice");
      const colega = harness.connect("bob");
      await Promise.all([conectado(emisor), conectado(colega)]);
      await Promise.all([
        ingresar(emisor, "room-a"),
        ingresar(colega, "room-a"),
      ]);

      const broadcast = t.mock.method(
        harness.app.io.sockets.adapter,
        "broadcast",
      );
      const emisiones = () =>
        broadcast.mock.calls.filter(
          ({ arguments: [packet] }) => packet.data[0] === "message:new",
        );
      const rechazo = errorDeSala(emisor, () =>
        emisor.emit("message:send", {
          roomId: "room-a",
          content: "No guardar",
        }),
      );
      await guardadoEnCurso.promesa;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(emisiones().length, 0);
      terminarGuardado.rechazar(new Error("Firestore unavailable"));
      assert.equal((await rechazo).code, "MESSAGE_PERSISTENCE_FAILED");
      assert.equal(emisiones().length, 0);
    },
  );

  it("limpia presencia al usar room:leave", async () => {
    const harness = await nuevoHarness();
    const observador = harness.connect("bob");
    const invitado = harness.connect("guest");
    await Promise.all([conectado(observador), conectado(invitado)]);
    await ingresar(observador, "room-a");
    const online = presencia(observador, "uid-guest", "online");
    await ingresar(invitado, "room-a");
    await online;

    const left = new Promise<{ roomId: string }>((resolve) =>
      invitado.once("room:left", resolve),
    );
    const offline = presencia(observador, "uid-guest", "offline");
    invitado.emit("room:leave", { roomId: "room-a" });
    assert.equal((await left).roomId, "room-a");
    assert.equal((await offline).status, "offline");
  });

  it("expone un endpoint de salud HTTP", async () => {
    const harness = await nuevoHarness();
    const response = await fetch(`${harness.url}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { estado: "ok" });
  });

  it("incluye el tracker de presencia por proceso", () => {
    const presence = new PresenceTracker();
    assert.equal(
      presence.agregar("room-a", "socket-a", {
        uid: "uid-a",
        displayName: "A",
        avatar: "avatar-1",
      }),
      true,
    );
    assert.equal(
      presence.agregar("room-a", "socket-b", {
        uid: "uid-a",
        displayName: "A",
        avatar: "avatar-1",
      }),
      false,
    );
    assert.equal(presence.usuariosEnSala("room-a").length, 1);
    assert.equal(presence.quitar("room-a", "socket-a")?.quedoOffline, false);
    assert.equal(presence.quitarSocket("socket-b").length, 1);
    assert.equal(presence.usuariosEnSala("room-a").length, 0);
  });
});
