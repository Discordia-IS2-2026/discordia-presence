//Configuracion -> variables de entorno
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} no está definido`);
  return value;
}

export const config = {
  serviceName: "discordia-presence",
  port: Number(process.env.PORT ?? 4050),
  logLevel: process.env.LOG_LEVEL ?? "info",

  //Mismo secreto que discordia-users y discordia-gateway.
  //Este servicio tambien verifica el JWT: no depende del header x-user-id, asi
  //sigue siendo seguro aunque en la nube quede expuesto publicamente.
  jwtSecret: required("JWT_SECRET"),

  //Estado efimero de presencia: conteo de conexiones activas por usuario.
  //Tambien provee el pub/sub del redis-adapter entre instancias.
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",

  //Origenes permitidos si un navegador se conecta directo al servicio (sin gateway).
  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),

  //Opcional para la nube: si esta definido, solo se aceptan handshakes que
  //traigan este valor en x-internal-token (lo agrega el gateway).
  internalServiceToken: process.env.INTERNAL_SERVICE_TOKEN || undefined,

  presence: {
    //Red de seguridad: si una instancia muere sin procesar un disconnect, la
    //clave expira y el usuario deja de figurar "en linea" para siempre.
    keyTtlSeconds: Number(process.env.PRESENCE_KEY_TTL_SECONDS ?? 86400),
    //Tope de userIds por suscripcion (la lista de miembros pagina de a 100).
    maxSubscribeIds: Number(process.env.PRESENCE_MAX_SUBSCRIBE_IDS ?? 500),
    //CA2: sin actividad durante este tiempo, el usuario pasa a "ausente".
    idleTimeoutMs: Number(process.env.PRESENCE_IDLE_TIMEOUT_MS ?? 300000),
    //Cada cuanto el sweeper revisa quien superó el umbral.
    sweepIntervalMs: Number(process.env.PRESENCE_SWEEP_INTERVAL_MS ?? 15000),
  },

  //Actividad "escuchando ahora": el servicio consulta Spotify en nombre de los
  //usuarios conectados. Los tokens los entrega discordia-users (/internal/spotify).
  spotify: {
    //Se puede apagar sin desplegar nada (p. ej. si Spotify no esta configurado).
    activityEnabled: process.env.SPOTIFY_ACTIVITY_ENABLED !== "false",
    //Cada cuanto se consulta la cancion actual (Spotify recomienda no abusar).
    pollIntervalMs: Number(process.env.SPOTIFY_POLL_INTERVAL_MS ?? 30000),
    //TTL de la actividad en Redis: si el sondeo deja de correr (o Spotify falla),
    //la actividad desaparece sola en vez de quedar pegada para siempre.
    activityTtlSeconds: Number(process.env.SPOTIFY_ACTIVITY_TTL_SECONDS ?? 90),
    //El sondeo va en una sola instancia: lock en Redis para no duplicar llamadas.
    pollLockTtlMs: Number(process.env.SPOTIFY_POLL_LOCK_TTL_MS ?? 60000),
    //Tope del endpoint interno de tokens de discordia-users.
    batchSize: 100,
    apiBaseUrl: (process.env.SPOTIFY_API_BASE_URL ?? "https://api.spotify.com").replace(/\/$/, ""),
    requestTimeoutMs: Number(process.env.SPOTIFY_REQUEST_TIMEOUT_MS ?? 5000),
  },

  //discordia-users: entrega los access tokens de Spotify y guarda el estado de
  //la conexion. Solo se llama desde esta red interna.
  usersServiceUrl: (process.env.USERS_SERVICE_URL ?? "http://localhost:8000").replace(/\/$/, ""),
};
