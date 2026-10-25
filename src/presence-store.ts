import { createClient, RedisClientType } from "redis";
import { config } from "./config";

// Estado efimero de presencia. NO es la fuente de verdad de la conexion (esa es
// el socket); guarda cuantas conexiones activas tiene cada usuario, para que
// multi-dispositivo y multi-instancia den el mismo resultado.
export interface PresenceStore {
  //Registra una conexion y devuelve el total resultante.
  connect(userId: string): Promise<number>;
  //Cierra una conexion y devuelve el total resultante (nunca negativo).
  disconnect(userId: string): Promise<number>;
  //Conexiones activas de cada usuario pedido (0 si no hay).
  getConnections(userIds: string[]): Promise<Record<string, number>>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

const key = (userId: string) => `presence:user:${userId}`;

// Incrementa y renueva el TTL en una sola operacion atomica.
const INCR_WITH_TTL = `local n = redis.call('incr', KEYS[1]) redis.call('expire', KEYS[1], ARGV[1]) return n`;
// Decrementa; si llega a cero o por debajo, borra la clave. Atomico: un
// disconnect tardio nunca deja un contador negativo.
const DECR_FLOOR = `local n = redis.call('decr', KEYS[1]) if n <= 0 then redis.call('del', KEYS[1]) return 0 end return n`;

export class RedisPresenceStore implements PresenceStore {
  private readonly client: RedisClientType;
  private connecting: Promise<unknown> | null = null;

  constructor(url = config.redisUrl) {
    this.client = createClient({ url, socket: { reconnectStrategy: (r) => Math.min(r * 200, 3000) } }) as RedisClientType;
    this.client.on("error", () => undefined); // los errores se reflejan en /readyz, no tumban el proceso
  }

  private async ready(): Promise<RedisClientType> {
    if (!this.client.isOpen) this.connecting ??= this.client.connect().finally(() => (this.connecting = null));
    if (this.connecting) await this.connecting;
    return this.client;
  }

  async connect(userId: string) {
    const result = await (await this.ready()).eval(INCR_WITH_TTL, {
      keys: [key(userId)],
      arguments: [String(config.presence.keyTtlSeconds)],
    });
    return Number(result);
  }

  async disconnect(userId: string) {
    const result = await (await this.ready()).eval(DECR_FLOOR, { keys: [key(userId)], arguments: [] });
    return Number(result);
  }

  async getConnections(userIds: string[]) {
    if (userIds.length === 0) return {};
    const values = await (await this.ready()).mGet(userIds.map(key));
    const counts: Record<string, number> = {};
    userIds.forEach((id, index) => {
      counts[id] = Number(values[index] ?? 0);
    });
    return counts;
  }

  async ping() {
    await (await this.ready()).ping();
  }

  async close() {
    if (this.client.isOpen) await this.client.quit();
  }
}

// Implementacion en memoria: para tests y para correr sin Redis en desarrollo.
export class InMemoryPresenceStore implements PresenceStore {
  private readonly counts = new Map<string, number>();

  async connect(userId: string) {
    const next = (this.counts.get(userId) ?? 0) + 1;
    this.counts.set(userId, next);
    return next;
  }

  async disconnect(userId: string) {
    const next = Math.max((this.counts.get(userId) ?? 0) - 1, 0);
    if (next === 0) this.counts.delete(userId);
    else this.counts.set(userId, next);
    return next;
  }

  async getConnections(userIds: string[]) {
    const counts: Record<string, number> = {};
    for (const id of userIds) counts[id] = this.counts.get(id) ?? 0;
    return counts;
  }

  async ping() {
    /* siempre disponible */
  }

  async close() {
    /* nada que cerrar */
  }
}
