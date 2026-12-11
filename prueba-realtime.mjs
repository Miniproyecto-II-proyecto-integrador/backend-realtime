/**
 *
 * cd backend-realtime
 * $env:FIREBASE_ID_TOKEN="TU_ID_TOKEN_FIREBASE"
 * $env:ROOM_ID="ID_REAL_DE_UNA_SALA"
 * node prueba-realtime.mjs
 */

import { io } from "socket.io-client";

const URL_REALTIME = "https://backend-realtime-nzkm.onrender.com";

const token = process.env.FIREBASE_ID_TOKEN;
const roomId = process.env.ROOM_ID;

if (!token) {
  throw new Error("Falta FIREBASE_ID_TOKEN");
}

if (!roomId) {
  throw new Error("Falta ROOM_ID");
}

const socket = io(URL_REALTIME, {
  auth: { token },
  transports: ["websocket", "polling"],
  timeout: 30_000,
  reconnection: false,
});

socket.on("connect", () => {
  console.log("Conectado:", socket.id);

  socket.emit("room:join", { roomId });
});

socket.on("media:state", (payload) => {
  console.log("Cambio recibido:", payload);
});

socket.on("screen:state", (payload) => {
  console.log("screen:state:", payload);
});

socket.on("room:error", (payload) => {
  console.log("room:error:", payload);
});

socket.on("connect_error", (error) => {
  console.log("connect_error:", error.message);
});

socket.on("disconnect", (reason) => {
  console.log("Desconectado:", reason);
});

socket.on("room:joined", async (payload) => {
  console.log("Ingreso confirmado:", payload);

  const media = await socket
    .timeout(5000)
    .emitWithAck("media:state", {
      roomId,
      cameraEnabled: false,
      microphoneEnabled: true,
    });

  console.log("Ack media:", media);

  const inicio = await socket
    .timeout(5000)
    .emitWithAck("screen:start", { roomId });

  console.log("Ack screen:start:", inicio);

  if (inicio.ok) {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const fin = await socket.timeout(5000).emitWithAck("screen:stop", {
      roomId,
      reason: "stopped",
    });

    console.log("Ack screen:stop:", fin);
  }

  socket.disconnect();
});
