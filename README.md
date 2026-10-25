# discordia-presence

Presencia de usuario en tiempo real: indica si un usuario está **en línea** para
quienes miran su perfil o la lista de miembros de un servidor.

- **Puerto:** `4050` (HTTP de salud). El socket va por el gateway.
- **Socket.IO:** path `/presence-socket`, solo WebSocket.
- **Estado:** Redis (`presence:user:{userId}`, conteo de conexiones con TTL).
- **Multi-instancia:** `@socket.io/redis-adapter` reparte los deltas entre instancias.

## Alcance actual (CA1)

| Estado | Cuándo |
|---|---|
| `online` | el usuario tiene al menos una conexión activa (web y/o mobile) |
| `offline` | cerró todas sus conexiones (CA4) |

`idle` (CA2) y `dnd` / `invisible` (CA3) se agregan después sin cambiar el protocolo.

## Contrato del socket

Conexión: `auth.token` = access token (o `?token=` vía gateway). Rechaza refresh
tokens y tokens inválidos con `unauthorized`.

| Dirección | Evento | Payload | Respuesta |
|---|---|---|---|
| cliente → servidor | `presence:subscribe` | `{ userIds: string[] }` (1–500 UUIDs) | ack: `{ users: { [userId]: "online" \| "offline" } }` o `{ error }` |
| cliente → servidor | `presence:unsubscribe` | `{ userIds: string[] }` | ack vacío |
| servidor → cliente | `presence:changed` | `{ userId, status, occurredAt }` | — |

Protocolo *snapshot + deltas*: el ack de `subscribe` es la verdad; después llegan
solo los cambios. Al reconectar, el cliente debe volver a suscribirse (las rooms se pierden).

## Variables de entorno

Ver `.env.example`. Obligatoria: `JWT_SECRET`. Relevantes:

- `REDIS_URL`: estado y adapter. Si el adapter no conecta, la instancia arranca igual
  y solo sirve a sus propios sockets.
- `PRESENCE_KEY_TTL_SECONDS` (86400): red de seguridad ante un proceso que muere sin cerrar conexiones.
- `PRESENCE_MAX_SUBSCRIBE_IDS` (500): tope por suscripción.
- `INTERNAL_SERVICE_TOKEN`: si se define, el handshake exige `x-internal-token`.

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

## Limitaciones conocidas (CA1)

- Cualquier usuario autenticado puede consultar la presencia de cualquier `userId`.
  Restringir a compañeros de servidor/DM requiere consultar `discordia-servers`; queda para después.
- Un proceso que muere sin cerrar conexiones deja al usuario "en línea" hasta que expira la clave
  (`PRESENCE_KEY_TTL_SECONDS`). CA2 (heartbeat) reducirá esa ventana.
