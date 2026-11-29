import { Timestamp } from "firebase-admin/firestore";

export interface SalaDocumento {
  nombre: string;
  ownerUid: string;
  createdAt: Timestamp;
  closingAt?: Timestamp;
}

export type EstadoSalaObservada =
  | { activa: true; nombre?: string }
  | { activa: false };

export type ObservarSala = (
  roomId: string,
  alCambiar: (estado: EstadoSalaObservada) => void,
  alFallar: (error: unknown) => void,
) => () => void;
