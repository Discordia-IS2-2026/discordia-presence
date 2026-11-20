# discordia-presence

Presencia de usuario en tiempo real: indica si un usuario está **en línea** para
quienes miran su perfil o la lista de miembros de un servidor.

- **Puerto:** `4050` (HTTP de salud). El socket va por el gateway.
- **Socket.IO:** path `/presence-socket`, solo WebSocket.
- **Estado:** Redis (`presence:user:{userId}`, conteo de conexiones con TTL).
- **Multi-instancia:** `@socket.io/redis-adapter` reparte los deltas entre instancias.

## Estados

Lo que ven OTROS usuarios:

| Estado | Cuándo |
|---|---|
| `online` | tiene al menos una conexión y actividad reciente (CA1) |
| `idle` | conectado, pero sin actividad durante `PRESENCE_IDLE_TIMEOUT_MS` (CA2) |
| `dnd` | eligió "no molestar" (CA3). La inactividad no lo cambia |
| `offline` | sin conexiones, o eligió "invisible" (CA3, sigue conectado) |

Elección manual (`presence:set-status`): `auto` (default), `dnd`, `invisible`.
Dura mientras la sesión esté activa: al cerrar la última conexión vuelve a `auto`.
No se persiste en `discordia-users`.

## Contrato del socket

Conexión: `auth.token` = access token (o `?token=` vía gateway). Rechaza refresh
tokens y tokens inválidos con `unauthorized`.

| Dirección | Evento | Payload | Respuesta |
|---|---|---|---|
| cliente → servidor | `presence:subscribe` | `{ userIds: string[] }` (1–500 UUIDs) | ack: `{ users: { [userId]: status }, activities?: { [userId]: activity } }` o `{ error }` |
| cliente → servidor | `presence:unsubscribe` | `{ userIds: string[] }` | ack vacío |
| cliente → servidor | `presence:activity` | — (heartbeat, CA2) | — |
| cliente → servidor | `presence:set-status` | `{ status: "auto" \| "dnd" \| "invisible" }` | ack: `{ status }` o `{ error }` |
| servidor → cliente | `presence:changed` | `{ userId, status, occurredAt }` | — |
| servidor → cliente | `presence:activity-changed` | `{ userId, activity: UserActivity \| null, occurredAt }` | — |

Protocolo *snapshot + deltas*: el ack de `subscribe` es la verdad; después llegan
solo los cambios, y sólo cuando el estado visible (o la actividad) cambia. Al
reconectar, el cliente debe volver a suscribirse (las rooms se pierden) y reenviar
su elección manual si no es `auto`.

## Actividad ("escuchando ahora")

`discordia-presence` consulta Spotify cada `SPOTIFY_POLL_INTERVAL_MS` (30 s) por
los usuarios conectados con estado visible. Los tokens los entrega
`discordia-users` (`/internal/spotify/tokens`); el refresco y el estado de la
conexión siguen siendo responsabilidad de ese servicio. La actividad se guarda en
Redis (`presence:spotify:{userId}`) con TTL corto.

```ts
interface SpotifyActivity {
  kind: "spotify";
  title: string;
  artist: string | null;
  album: string | null;
  albumArtUrl: string | null;
  trackUrl: string | null;
  isPlaying: boolean;
  updatedAt: string; // ISO 8601
}
```

- Se muestra con `online`, `idle` y `dnd`; `invisible` y `offline` la ocultan
  (el snapshot no la incluye y se emite `activity: null` si el usuario pasa a
  invisible/offline).
- Solo se emite un delta si cambia la canción o el estado de reproducción; el
  mismo tema en dos sondeos no repite el evento.
- Un lock en Redis hace que una sola instancia sondee Spotify por vuelta; todas
  reparten los deltas con el redis-adapter.
- Si Spotify responde `401`, se pide un token nuevo a users y se reintenta una
  vez. Un `403` marca la conexión como `error`; `429` o fallas de red conservan
  la última actividad (su TTL la hará expirar).

Heartbeat: el cliente manda `presence:activity` como máximo cada 30 s mientras el
usuario interactúa. El servidor decide la ausencia; el cliente sólo reporta actividad.

## Variables de entorno

Ver `.env.example`. Obligatoria: `JWT_SECRET`. Relevantes:

- `REDIS_URL`: estado y adapter. Si el adapter no conecta, la instancia arranca igual
  y solo sirve a sus propios sockets.
- `PRESENCE_KEY_TTL_SECONDS` (86400): red de seguridad ante un proceso que muere sin cerrar conexiones.
- `PRESENCE_IDLE_TIMEOUT_MS` (300000): CA2, inactividad antes de pasar a `idle`.
- `PRESENCE_SWEEP_INTERVAL_MS` (15000): cada cuánto se revisa quién superó el umbral.
- `PRESENCE_MAX_SUBSCRIBE_IDS` (500): tope por suscripción.
- `INTERNAL_SERVICE_TOKEN`: si se define, el handshake exige `x-internal-token`.
- `USERS_SERVICE_URL`: base de `discordia-users` para los tokens de Spotify.
- `SPOTIFY_ACTIVITY_ENABLED` (true): apaga el sondeo sin desplegar cambios.
- `SPOTIFY_POLL_INTERVAL_MS` (30000), `SPOTIFY_ACTIVITY_TTL_SECONDS` (90),
  `SPOTIFY_POLL_LOCK_TTL_MS` (60000).

## Desarrollo

```bash
npm install
npm run dev          # ts-node-dev con recarga
npm test             # unit + socket en memoria
npm run test:coverage

# Incluye tests contra Redis real y multi-instancia:
docker run -d --rm -p 16379:6379 redis:7-alpine
PRESENCE_TEST_REDIS_URL=redis://localhost:16379 npm test
```

Sin `PRESENCE_TEST_REDIS_URL` esos tests se omiten.

## Limitaciones conocidas

- Cualquier usuario autenticado puede consultar la presencia de cualquier `userId`.
  Restringir a compañeros de servidor/DM requiere consultar `discordia-servers`; queda para después.
- Un proceso que muere sin cerrar conexiones deja al usuario "en línea" hasta que el sweeper
  detecta que no quedan conexiones (o expira la clave, `PRESENCE_KEY_TTL_SECONDS`).
- El sweeper recorre todos los usuarios conectados en cada pasada: escala bien para miles, no para millones.
