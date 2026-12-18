import { FieldPath } from "firebase-admin/firestore";
import { obtenerFirestore } from "./config/firebase";
import { inicializarFirebaseAdmin } from "./config/firebase";
import { env } from "./config/env";
import { verificarTokenFirebase } from "./middlewares/socketAuth";
import { guardarMensaje } from "./repositories/messages.repository";
import { observarSala, obtenerSala } from "./repositories/rooms.repository";
import { crearServidorRealtime } from "./app";

inicializarFirebaseAdmin();

const { httpServer } = crearServidorRealtime(
  {
    iceServers: env.iceServers,
    verifyIdToken: verificarTokenFirebase,
    getRoom: obtenerSala,
    getProfile: async (uid) => {
      const perfil = await obtenerFirestore().collection("users").doc(uid).get();
      if (!perfil.exists) return null;
      const username = perfil.get("username");
      const avatar = perfil.get("avatar");
      return { username: typeof username === "string" && username.trim() ? username : "Usuario", avatar: typeof avatar === "string" ? avatar : "" };
    },
    getAvatar: async (uid) => {
      const perfiles = await obtenerFirestore()
        .collection("users")
        .where(FieldPath.documentId(), "==", uid)
        .select("avatar")
        .limit(1)
        .get();
      const avatar = perfiles.docs[0]?.get("avatar");
      return typeof avatar === "string" ? avatar : null;
    },
    watchRoom: observarSala,
    saveMessage: ({ roomId, ...mensaje }) => guardarMensaje(roomId, mensaje),
  },
  env.corsOrigins,
);

httpServer.listen(env.port, () => {
  console.info(`[backend-realtime] escuchando en el puerto ${env.port}`);
});
