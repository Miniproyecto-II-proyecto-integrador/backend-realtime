import "dotenv/config";

function leerPuerto(valor: string | undefined): number {
  const puerto = Number(valor ?? 3001);
  if (!Number.isInteger(puerto) || puerto < 1 || puerto > 65535) {
    throw new Error("PORT debe ser un entero entre 1 y 65535");
  }
  return puerto;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export function leerIceServers(valor: string | undefined): IceServerConfig[] {
  if (!valor?.trim()) return [];
  let datos: unknown;
  try { datos = JSON.parse(valor); } catch { throw new Error("WEBRTC_ICE_SERVERS debe ser JSON válido"); }
  if (!Array.isArray(datos) || datos.length > 10) throw new Error("WEBRTC_ICE_SERVERS debe ser una lista de hasta 10 servidores");
  return datos.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Servidor ICE inválido");
    const servidor = item as Record<string, unknown>;
    const urls = typeof servidor.urls === "string" ? [servidor.urls] : servidor.urls;
    if (!Array.isArray(urls) || !urls.length || urls.length > 10 || !urls.every((url) => typeof url === "string" && /^(stun|stuns|turn|turns):\S+$/i.test(url) && url.length <= 2048)) throw new Error("URLs ICE inválidas");
    const turn = urls.some((url) => /^turns?:/i.test(url));
    if ((servidor.username !== undefined && typeof servidor.username !== "string") || (servidor.credential !== undefined && typeof servidor.credential !== "string") || (turn && (!servidor.username || !servidor.credential))) throw new Error("Credenciales TURN inválidas");
    return { urls: typeof servidor.urls === "string" ? urls[0] : urls, ...(servidor.username !== undefined ? { username: servidor.username as string } : {}), ...(servidor.credential !== undefined ? { credential: servidor.credential as string } : {}) };
  });
}

export const env = {
  port: leerPuerto(process.env.PORT),
  corsOrigins: (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? "",
  iceServers: leerIceServers(process.env.WEBRTC_ICE_SERVERS),
};
