# Guia frontend para US-13 y US-14

Este documento describe como integrar el frontend con los cambios ya implementados
en `backend-realtime`.

## Estado real del frontend

Antes de integrar estas historias, hay que tener en cuenta lo siguiente:

- El frontend ya usa `socket.io-client` y `RTCPeerConnection` nativo.
- Los sockets se crean en [Sala.tsx](../frontend/src/pages/Sala.tsx).
- Los tipos Socket.IO estan en [webrtc.ts](../frontend/src/types/webrtc.ts).
- Las pistas locales se administran en [useMediosLocales.ts](../frontend/src/hooks/useMediosLocales.ts).
- Las conexiones WebRTC se administran en [useWebRTC.ts](../frontend/src/hooks/useWebRTC.ts).
- Los botones de cámara y micrófono ya existen.
- El frontend publica `media:state`, pero todavía no envia ni procesa el ack.
- El botón «Compartir pantalla» todavia esta deshabilitado.
- No existe una implementación de `getDisplayMedia()` en el frontend.
- No hay que modificar `backend-api` para estas dos historias.

## Arquitectura actual

```text
Navegador
  |
  | Socket.IO: eventos de sala y estado
  v
backend-realtime
  |
  | Señales WebRTC
  v
Navegador remoto

Medios de audio/video
  ----------------> RTCPeerConnection
```

El backend no activa ni desactiva dispositivos físicos. El frontend:

- Obtiene las pistas con `getUserMedia()`.
- Obtiene pantalla con `getDisplayMedia()`.
- Cambia pistas con `RTCRtpSender.replaceTrack()`.
- Usa Socket.IO para comunicar el estado y coordinar presentación.

## US-13: estados de cámara y micrófono

### Que ya hace el frontend

[useMediosLocales.ts](../frontend/src/hooks/useMediosLocales.ts):

- Pide cámara o micrófono con `getUserMedia()`.
- Bloquea el botón mientras espera permisos.
- Detiene completamente la pista al apagar el dispositivo.
- Detecta pistas que terminan inesperadamente.
- Explica permisos, dispositivos ausentes y dispositivos ocupados.

[useWebRTC.ts](../frontend/src/hooks/useWebRTC.ts):

- Publica automáticamente `{ roomId, cameraEnabled, microphoneEnabled }`.
- Reemplaza las pistas de los pares cuando cambian los tracks locales.
- Actualiza el estado recibido de otro participante.
- Ya usa `null` para indicar «estado todavía sin informar».

### Cambio necesario

El frontend debe actualizar los tipos Socket.IO para aceptar y enviar ack:

```typescript
type RespuestaAck =
  | { ok: true }
  | { ok: false; code: string; message: string };

type EventosCliente = {
  "media:state": (
    payload: {
      roomId: string;
      cameraEnabled: boolean;
      microphoneEnabled: boolean;
    },
    ack?: (respuesta: RespuestaAck) => void,
  ) => void;

  "screen:start": (
    payload: { roomId: string },
    ack?: (respuesta: RespuestaAck) => void,
  ) => void;

  "screen:stop": (
    payload: { roomId: string; reason?: "stopped" | "lost" },
    ack?: (respuesta: RespuestaAck) => void,
  ) => void;
};
```

Los tipos deben añadirse a [webrtc.ts](../frontend/src/types/webrtc.ts).

### Enviar el estado con ack

En `publicarMedios()` de [useWebRTC.ts](../frontend/src/hooks/useWebRTC.ts),
reemplazar el `socket.emit` simple por un ack con timeout:

```typescript
async function publicarMediosConAck() {
  if (!admitido || !socket.connected) return;

  const { video, audio } = obtenerPistas();
  const estado = {
    cameraEnabled: video?.readyState === "live",
    microphoneEnabled: audio?.readyState === "live",
  };

  try {
    const respuesta = await socket
      .timeout(5000)
      .emitWithAck("media:state", { roomId, ...estado });

    if (!respuesta.ok) {
      mostrarError(respuesta.message);
    }
  } catch {
    mostrarError(
      "No pudimos sincronizar el estado de cámara y micrófono.",
    );
  }
}
```

No conviene revertir aquí automáticamente el dispositivo físico. El usuario ya
obtuvo o detuvo la pista antes de publicarla. El ack sirve para que la interfaz
deshaga visualmente un cambio optimista o muestre que no se confirmó.

### Evento recibido

[useWebRTC.ts](../frontend/src/hooks/useWebRTC.ts) ya actualiza los pares al recibir
`media:state`. Debe continuar actualizando por `socketId`, no por `uid`, porque
una persona puede tener varias pestañas o sockets.

Payload esperado:

```typescript
{
  roomId: string;
  socketId: string;
  uid: string;
  displayName: string;
  cameraEnabled: boolean | null;
  microphoneEnabled: boolean | null;
}
```

Los nombres `uid` y `displayName` son útiles para lector de pantalla.

### Llegada tardía

El servidor entrega `cameraEnabled` y `microphoneEnabled` dentro de
`webrtc:peers`.

```typescript
peer.cameraEnabled;
peer.microphoneEnabled;
```

Si el valor es `null`, mostrar «sin informar» o un indicador de carga.
No mostrarlo como cámara o micrófono apagado.

### Accesibilidad US-13

El elemento de anuncio existente en [Sala.tsx](../frontend/src/pages/Sala.tsx)
puede continuar mostrando cambios locales y remotos mediante `aria-live`.

Debe anunciarse, por ejemplo:

- `Tu cámara está apagada`.
- `Tu micrófono está apagado`.
- `Cámara de Ana encendida`.
- `Micrófono de Luis apagado`.

No depende del backend controlar el lector de pantalla.

### Tests frontend recomendados

Probar:

1. Cámara encendida/apagada.
2. Micrófono encendido/apagado.
3. Error de permiso denegado.
4. Cámara o micrófono desconectados.
5. Ack exitoso.
6. Ack fallido.
7. Timeout sin ack.
8. Llegada tardía con estado confirmado.
9. Llegada tardía con estado `null`.
10. Dos pestañas de la misma cuenta.
11. Navegación con teclado y anuncios en lector de pantalla.

## US-14: compartir pantalla

### Que hace el backend

El backend mantiene en memoria:

- Una sola presentación por sala.
- El `socketId`, `uid`, nombre y avatar del presentador.
- La fecha de inicio.
- El estado para llegadas tardías.

El backend no abre el selector del navegador y no recibe pistas de pantalla.

### Eventos disponibles

#### `screen:start`

Dirección: cliente a servidor.

```typescript
socket.timeout(5000).emitWithAck(
  "screen:start",
  { roomId },
);
```

Emitir solo después de que `getDisplayMedia()` se resuelva y la pista haya sido
añadida a las conexiones WebRTC.

Respuesta exitosa:

```typescript
{ ok: true }
```

Errores posibles:

- `INVALID_ROOM_ID`
- `NOT_IN_ROOM`
- `SCREEN_ALREADY_SHARED`
- `TOO_MANY_PENDING_SCREEN_REQUESTS`
- `INVALID_TOKEN`
- `AUTH_REQUIRED`
- `AUTH_UNAVAILABLE`

#### `screen:stop`

Dirección: cliente a servidor.

```typescript
socket.timeout(5000).emitWithAck(
  "screen:stop",
  { roomId, reason: "stopped" },
);
```

Usar `reason: "lost"` si la captura o transmisión falló.

El ack puede ser:

```typescript
{ ok: true }
```

o:

```typescript
{
  ok: false,
  code: "INVALID_SCREEN_STATE" | "NOT_IN_ROOM",
  message: "...",
}
```

#### `screen:state`

Dirección: servidor a todos los miembros de la sala.

```typescript
type MotivoPantalla =
  | "sync"
  | "started"
  | "stopped"
  | "lost"
  | "left"
  | "disconnected";

{
  roomId: string;
  presenter: {
    socketId: string;
    uid: string;
    displayName: string;
    avatar: string;
    startedAt: string;
  } | null;
  reason: MotivoPantalla;
}
```

### Comprobacion de soporte

Antes de habilitar el botón:

```typescript
const puedeCompartir =
  window.isSecureContext &&
  typeof navigator.mediaDevices?.getDisplayMedia === "function";
```

Usar HTTP regular no es válido en general. Compartir pantalla requiere HTTPS o
`localhost`.

Si no es compatible:

- Mantener el botón deshabilitado.
- Mostrar una explicación visible.
- Añadir la explicación al `aria-describedby` del botón.

### Implementación recomendada

La implementación debe integrarse con el `RTCPeerConnection` existente. No se
debe crear una segunda negociación desde cero.

Una opción limpia es añadir a [useWebRTC.ts](../frontend/src/hooks/useWebRTC.ts):

```typescript
function reemplazarPistaVideo(pista: MediaStreamTrack | null) {
  for (const par of sesion.current?.paresVisibles ?? []) {
    // Exponer este método dentro de gestionarLlamada es necesario.
  }
}
```

Como `pares` y `PC` están dentro de `gestionarLlamada`, la API debe exponerse
desde el hook. Ejemplo:

```typescript
return {
  actualizarPistas,
  reemplazarPistaVideo(pista: MediaStreamTrack | null) {
    for (const par of pares.values()) {
      const pc = par.pc;
      if (!pc) continue;

      encolar(par, async () => {
        const transceptores = pc
          .getTransceivers()
          .filter((item) => item.receiver.track.kind === "video");
        const transceptor =
          transceptores.find((item) => item.mid !== null) ??
          transceptores[0];

        if (transceptor) {
          await transceptor.sender.replaceTrack(pista);
        }
      });
    }
  },
};
```

Este método debe reservarse para desarrollo interno del hook y evitar llamadas
directas desde componentes que no conozcan los pares.

La pista de cámara se conserva en `useMediosLocales`; no debe detenerse al
comenzar a compartir. Al final se reemplaza nuevamente por su track:

```text
cámara -> pista de pantalla -> cámara
```

### Iniciar presentación

Secuencia correcta:

1. Comprobar soporte.
2. Deshabilitar el botón y mostrar loading.
3. Ejecutar `getDisplayMedia()` por acción directa del usuario.
4. Obtener la primera pista de video.
5. Confirmar que está activa.
6. Reemplazar la pista de cámara en cada `RTCRtpSender`.
7. Registrar `track.onended`.
8. Emitir `screen:start`.
9. Esperar el ack.
10. Si el ack falla, detener la pista y restaurar cámara.

Ejemplo conceptual:

```typescript
async function iniciarCompartirPantalla() {
  setScreenLoading(true);

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
    });

    const pistaPantalla = stream.getVideoTracks()[0];
    if (!pistaPantalla) throw new Error("SCREEN_TRACK_MISSING");

    await reemplazarPistaVideo(pistaPantalla);

    pistaPantalla.onended = () => {
      void detenerCompartirPantalla("stopped");
    };

    const respuesta = await socket
      .timeout(5000)
      .emitWithAck("screen:start", { roomId });

    if (!respuesta.ok) {
      pistaPantalla.stop();
      await reemplazarPistaVideo(pistaCamara);
      mostrarError(respuesta.message);
    }
  } catch (error) {
    if (
      error instanceof DOMException &&
      (error.name === "NotAllowedError" ||
       error.name === "AbortError")
    ) {
      // Cancelación del selector: mantener la sala sin cambios.
      // No emitir screen:start ni screen:stop.
    } else {
      mostrarError(
        "No se pudo iniciar la presentación de pantalla.",
      );
    }
  } finally {
    setScreenLoading(false);
  }
}
```

La detección exacta de cancelación frente a permiso denegado puede variar según
el navegador. Los navegadores no ofrecen siempre una diferencia confiable.
Para cumplir el escenario, una cancelación no debe crear un `room:error` ni
modificar el estado de presentación.

### Detener presentación

El frontend debe detener la presentación desde:

- Botón «Dejar de compartir».
- Evento `track.onended`.
- Cambio de salida de la sala.
- Cierre o desconexión.
- Pérdida detectada de la pista.

Ejemplo:

```typescript
async function detenerCompartirPantalla(
  reason: "stopped" | "lost" = "stopped",
) {
  setScreenLoading(true);

  const respuesta = await socket
    .timeout(5000)
    .emitWithAck("screen:stop", { roomId, reason });

  await reemplazarPistaVideo(pistaCamara);
  pistaPantalla?.stop();

  if (!respuesta.ok) {
    mostrarError(respuesta.message);
  }

  setScreenLoading(false);
}
```

Si el navegador dispara `onended`, no llamar `pistaPantalla.stop()` primero
porque el evento ya indica el fin natural.

### Restauración de cámara

Al terminar se reemplaza la pista por la cámara local solo si `camara` esta
activa:

```typescript
const pistaCamara =
  camara.estado === "activo"
    ? camara.stream.getVideoTracks()[0] ?? null
    : null;

await reemplazarPistaVideo(pistaCamara);
```

Si la cámara estaba apagada, reemplazar la pista remota por `null`. Mostrar
avatar o indicador de cámara apagada en lugar de seguir mostrando escritorio.

### Escuchar `screen:state`

Agregar el listener antes de `room:join`.

```typescript
socket.on("screen:state", (payload) => {
  if (payload.roomId !== roomId) return;

  switch (payload.reason) {
    case "sync":
      setPresenter(payload.presenter);
      break;

    case "started":
      setPresenter(payload.presenter);
      announce(
        `${payload.presenter?.displayName ?? "Un participante"} está compartiendo su pantalla.`,
      );
      break;

    case "stopped":
      setPresenter(null);
      announce("La presentación de pantalla terminó.");
      break;

    case "lost":
      setPresenter(null);
      showError(
        "La transmisión de pantalla se perdió.",
      );
      break;

    case "left":
      setPresenter(null);
      announce("El presentador salió de la sala.");
      break;

    case "disconnected":
      setPresenter(null);
      announce("La conexión del presentador se perdió.");
      break;
  }
});
```

`sync` no debe anunciarse como inicio. Solo pinta el estado actual.

### Estado visual y UX

Estados recomendados:

| Estado | Interfaz |
| --- | --- |
| Nadie presenta | Botón «Compartir pantalla» habilitado |
| Navegador sin soporte | Botón deshabilitado y explicación visible |
| Selector abierto | Spinner y botón deshabilitado |
| Compartiendo | Texto «Estás compartiendo tu pantalla» y «Dejar de compartir» |
| Otro presenta | Indicar nombre del presentador y bloquear otro inicio |
| Restaurando cámara | Loading en la tarjeta local |
| Error | Mensaje visible, opción reintentar y anuncio live |
| Llegada tardía | Estado inicial confirmado sin volver a anunciar `started` |

El botón no debe admitir múltiples pulsaciones mientras se espera el selector
o el ack.

### Pérdida de transmisión

Detectar al menos:

- `pistaPantalla.onended`.
- `pistaPantalla.onmute`.
- Error al reemplazar track.
- Desconexión WebRTC.

Si se perdió:

1. Restaurar cámara.
2. Emitir `screen:stop` con `reason: "lost"`.
3. Mostrar aviso.
4. Permitir reintentar.

No emitir `lost` por una cancelación voluntaria del selector.

### Limpieza al salir

La salida debe:

1. Dejar de compartir si hay una pista activa.
2. Emitir `room:leave`.
3. Detener pista de pantalla.
4. Restaurar o detener cámara.
5. Detener micrófono.
6. Cerrar `RTCPeerConnection`.
7. Desconectar el socket.

Ya existe liberación general de medios en [Sala.tsx](../frontend/src/pages/Sala.tsx).
La presentación debe incorporarse a ese mismo flujo.

## Ejemplo de registro de listeners

El orden recomendado:

```text
1. Crear socket
2. Registrar room:error
3. Registrar media:state
4. Registrar screen:state
5. Registrar listeners WebRTC
6. Emitir room:join
7. Esperar room:joined y webrtc:peers
```

No emitir `screen:start` antes de que `room:joined` confirme el ingreso.

## Checklist frontend

### US-13

- [ ] Agregar ack a `media:state`.
- [ ] Procesar `{ ok: false, code, message }`.
- [ ] Usar timeout y rollback visual.
- [ ] Actualizar estados remotos por `socketId`.
- [ ] Mostrar `null` como estado desconocido.
- [ ] Mantener anuncios con `aria-live`.
- [ ] Revisar permisos y dispositivos perdidos.

### US-14

- [ ] Añadir soporte visible para `getDisplayMedia()`.
- [ ] Mostrar spinner y deshabilitar pulsaciones.
- [ ] Añadir `screen:start` después de capturar.
- [ ] Añadir `screen:stop` al terminar.
- [ ] Usar `replaceTrack()` sin crear otra negociación.
- [ ] Manejar cancelación sin error de sala.
- [ ] Manejar denegación y fallo de captura.
- [ ] Restaurar cámara al finalizar.
- [ ] Escuchar `screen:state`.
- [ ] Implementar `sync`, `started`, `stopped`, `lost`, `left` y `disconnected`.
- [ ] Limpiar la presentación al salir.
- [ ] Añadir anuncios con lector de pantalla.
- [ ] Probar navegación con teclado y contraste.

## Pruebas sugeridas

### Manuales

1. Dos usuarios en la misma sala.
2. Usuario A inicia pantalla.
3. Usuario B recibe nombre del presentador.
4. Usuario C entra después y recibe estado `sync`.
5. Usuario A detiene desde la aplicación.
6. Todos vuelven a ver la cámara.
7. Usuario A detiene desde el botón del navegador.
8. Usuario B recibe `stopped`.
9. Usuario A cancela el selector.
10. No debe cambiar el estado ni aparecer error.
11. Presentador se desconecta.
12. Otros reciben `disconnected`.
13. Presentador sale.
14. Otros reciben `left`.

### Automatizadas

Agregar pruebas frontend de:

- Detección de soporte.
- Cancelación.
- Ack exitoso.
- Ack fallido.
- Timeout.
- Reemplazo/restauración de pistas.
- Evento `sync`.
- Eventos `started`, `stopped`, `lost`, `left` y `disconnected`.
- Limpieza al salir.

## Comandos de validación

Desde `frontend`:

```powershell
npm install
npm run build
npm run lint
npm run dev
```

Desde `backend-realtime`:

```powershell
npm test
npm run build
```

Resultado backend esperado: 45 pruebas aprobadas.
