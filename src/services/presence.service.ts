import {
  EstadoDispositivos,
  ParticipanteConexion,
  UsuarioPresente,
} from "../types/events";

interface UsuarioConexiones {
  usuario: UsuarioPresente;
  membresias: Map<string, symbol>;
}

interface SalidaPresencia {
  roomId: string;
  usuario: UsuarioPresente;
}

export class PresenceTracker {
  private readonly usuariosPorSala = new Map<
    string,
    Map<string, UsuarioConexiones>
  >();
  private readonly salasPorSocket = new Map<string, Set<string>>();
  private readonly estadosPorSala = new Map<
    string,
    Map<string, EstadoDispositivos>
  >();

  agregar(roomId: string, socketId: string, usuario: UsuarioPresente): boolean {
    let usuarios = this.usuariosPorSala.get(roomId);
    if (!usuarios) {
      usuarios = new Map();
      this.usuariosPorSala.set(roomId, usuarios);
    }

    let conexiones = usuarios.get(usuario.uid);
    const esPrimeraConexion = !conexiones;
    if (!conexiones) {
      conexiones = { usuario, membresias: new Map() };
      usuarios.set(usuario.uid, conexiones);
    }
    if (conexiones.membresias.has(socketId)) return false;
    conexiones.usuario = usuario;
    conexiones.membresias.set(socketId, Symbol());
    if (!this.estadosPorSala.has(roomId))
      this.estadosPorSala.set(roomId, new Map());
    this.estadosPorSala
      .get(roomId)!
      .set(socketId, { cameraEnabled: null, microphoneEnabled: null });

    let salas = this.salasPorSocket.get(socketId);
    if (!salas) {
      salas = new Set();
      this.salasPorSocket.set(socketId, salas);
    }
    salas.add(roomId);
    return esPrimeraConexion;
  }

  quitar(
    roomId: string,
    socketId: string,
  ): { usuario: UsuarioPresente; quedoOffline: boolean } | null {
    const usuarios = this.usuariosPorSala.get(roomId);
    if (!usuarios) return null;

    const entrada = [...usuarios.values()].find((item) =>
      item.membresias.has(socketId),
    );
    if (!entrada) return null;
    entrada.membresias.delete(socketId);
    this.estadosPorSala.get(roomId)?.delete(socketId);
    if (this.estadosPorSala.get(roomId)?.size === 0)
      this.estadosPorSala.delete(roomId);
    this.salasPorSocket.get(socketId)?.delete(roomId);
    if (this.salasPorSocket.get(socketId)?.size === 0) {
      this.salasPorSocket.delete(socketId);
    }

    if (entrada.membresias.size > 0) {
      return { usuario: entrada.usuario, quedoOffline: false };
    }
    usuarios.delete(entrada.usuario.uid);
    if (usuarios.size === 0) this.usuariosPorSala.delete(roomId);
    return { usuario: entrada.usuario, quedoOffline: true };
  }

  quitarSocket(socketId: string): SalidaPresencia[] {
    const salas = [...(this.salasPorSocket.get(socketId) ?? [])];
    const salidas: SalidaPresencia[] = [];
    for (const roomId of salas) {
      const resultado = this.quitar(roomId, socketId);
      if (resultado?.quedoOffline) {
        salidas.push({ roomId, usuario: resultado.usuario });
      }
    }
    this.salasPorSocket.delete(socketId);
    return salidas;
  }

  quitarSala(roomId: string): string[] {
    const sockets: string[] = [];
    for (const { membresias } of this.usuariosPorSala.get(roomId)?.values() ??
      []) {
      for (const socketId of membresias.keys()) {
        sockets.push(socketId);
        const salas = this.salasPorSocket.get(socketId);
        salas?.delete(roomId);
        if (salas?.size === 0) this.salasPorSocket.delete(socketId);
      }
    }
    this.usuariosPorSala.delete(roomId);
    this.estadosPorSala.delete(roomId);
    return sockets;
  }

  tieneUsuarios(roomId: string): boolean {
    return this.usuariosPorSala.has(roomId);
  }

  obtenerMembresia(
    roomId: string,
    socketId: string,
    uid: string,
  ): symbol | undefined {
    return this.usuariosPorSala.get(roomId)?.get(uid)?.membresias.get(socketId);
  }

  tieneConexion(roomId: string, socketId: string, uid: string): boolean {
    return this.obtenerMembresia(roomId, socketId, uid) !== undefined;
  }

  usuariosEnSala(roomId: string): UsuarioPresente[] {
    return [...(this.usuariosPorSala.get(roomId)?.values() ?? [])].map(
      ({ usuario }) => usuario,
    );
  }

  actualizarAvatar(uid: string, avatar: string): string[] {
    const salasActualizadas: string[] = [];
    for (const [roomId, usuarios] of this.usuariosPorSala) {
      const conexiones = usuarios.get(uid);
      if (!conexiones || conexiones.membresias.size === 0) continue;
      conexiones.usuario = { ...conexiones.usuario, avatar };
      salasActualizadas.push(roomId);
    }
    return salasActualizadas;
  }

  actualizarEstado(
    roomId: string,
    socketId: string,
    estado: EstadoDispositivos,
  ): void {
    this.estadosPorSala.get(roomId)?.set(socketId, estado);
  }

  /** Devuelve la identidad y el estado de dispositivos de un socket dentro de una sala. */
  obtenerConexion(
    roomId: string,
    socketId: string,
  ): ParticipanteConexion | null {
    return (
      this.conexionesEnSala(roomId).find(
        (conexion) => conexion.socketId === socketId,
      ) ?? null
    );
  }

  conexionesEnSala(roomId: string): ParticipanteConexion[] {
    return [...(this.usuariosPorSala.get(roomId)?.values() ?? [])].flatMap(
      ({ usuario, membresias }) =>
        [...membresias.keys()].map((socketId) => ({
          socketId,
          ...usuario,
          ...(this.estadosPorSala.get(roomId)?.get(socketId) ?? {
            cameraEnabled: null,
            microphoneEnabled: null,
          }),
        })),
    );
  }
}
