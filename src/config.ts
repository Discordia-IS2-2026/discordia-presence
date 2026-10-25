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
};
