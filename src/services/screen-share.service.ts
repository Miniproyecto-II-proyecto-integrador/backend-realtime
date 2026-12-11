import { PresentadorPantalla } from "../types/events";

export type ResultadoInicio =
  | { ok: true; presentador: PresentadorPantalla }
  | { ok: false; presentadorActual: PresentadorPantalla };

/**
 * Guarda en memoria quién presenta en cada sala (US-14).
 * Regla: una sola presentación por sala a la vez; el presentador se identifica
 * por su socket, así una persona con dos pestañas solo presenta desde una.
 */
export class ScreenShareTracker {
  private readonly presentadorPorSala = new Map<string, PresentadorPantalla>();

  obtener(roomId: string): PresentadorPantalla | null {
    return this.presentadorPorSala.get(roomId) ?? null;
  }

  iniciar(
    roomId: string,
    datos: Omit<PresentadorPantalla, "startedAt">,
  ): ResultadoInicio {
    const actual = this.presentadorPorSala.get(roomId);
    if (actual && actual.socketId !== datos.socketId) {
      return { ok: false, presentadorActual: actual };
    }
    // Si el mismo socket repite el inicio se conserva la hora original.
    const presentador = actual ?? {
      ...datos,
      startedAt: new Date().toISOString(),
    };
    this.presentadorPorSala.set(roomId, presentador);
    return { ok: true, presentador };
  }

  /** Detiene la presentación solo si `socketId` es quien presenta. */
  detener(roomId: string, socketId: string): boolean {
    if (this.presentadorPorSala.get(roomId)?.socketId !== socketId)
      return false;
    this.presentadorPorSala.delete(roomId);
    return true;
  }

  /** Limpia todas las presentaciones de un socket y devuelve las salas afectadas. */
  quitarSocket(socketId: string): string[] {
    const salas: string[] = [];
    for (const [roomId, presentador] of this.presentadorPorSala) {
      if (presentador.socketId === socketId) salas.push(roomId);
    }
    for (const roomId of salas) this.presentadorPorSala.delete(roomId);
    return salas;
  }

  quitarSala(roomId: string): void {
    this.presentadorPorSala.delete(roomId);
  }
}
