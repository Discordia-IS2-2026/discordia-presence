import { createClient, RedisClientType } from "redis";
import { config } from "./config";
import { ManualChoice, parseActivity, PresenceState, UserActivity } from "./domain";

// Estado efimero de presencia. NO es la fuente de verdad de la conexion (esa es
// el socket); guarda lo necesario para calcular el estado visible de cada usuario,
// de forma que multi-dispositivo y multi-instancia den el mismo resultado.
export interface PresenceStore {
  //Registra una conexion y devuelve el total resultante.
  connect(userId: string): Promise<number>;
  //Cierra una conexion y devuelve el total resultante (nunca negativo).
  //Al llegar a cero limpia la elección manual y la inactividad (vuelve a automatico).
  disconnect(userId: string): Promise<number>;
  //Registra actividad del usuario en ese instante y lo saca de "inactivo".
  touch(userId: string, atMs: number): Promise<void>;
  //Marca inactivo al usuario si su ultima actividad es anterior a cutoffMs.
  //Devuelve true solo si hubo transicion (atomico: un solo ganador entre instancias).
  markIdleIfInactive(userId: string, cutoffMs: number): Promise<boolean>;
  setManual(userId: string, choice: ManualChoice | null): Promise<void>;
  readStates(userIds: string[]): Promise<Record<string, PresenceState>>;
  //Usuarios con al menos una conexion (puede traer alguno obsoleto: el sweeper lo corrige).
  listActive(): Promise<string[]>;
  forgetActive(userId: string): Promise<void>;
  //Guarda el ultimo estado publicado y devuelve el anterior (null si no habia).
  //Atomico: solo quien ve un cambio real emite el delta.
  swapPublished(userId: string, status: string): Promise<string | null>;
  //Actividad actual (Spotify). El TTL lo renueva cada sondeo.
  writeActivity(userId: string, activity: UserActivity | null): Promise<void>;
  readActivity(userId: string): Promise<UserActivity | null>;
  readActivities(userIds: string[]): Promise<Record<string, UserActivity | null>>;
  //Igual que swapPublished, para la firma de la actividad (null = sin actividad).
  swapPublishedActivity(userId: string, signature: string | null): Promise<string | null>;
  //Lock distribuido: solo una instancia sondea Spotify en cada vuelta.
  acquirePollLock(name: string, owner: string, ttlMs: number): Promise<boolean>;
  releasePollLock(name: string, owner: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

const keys = {
  count: (userId: string) => `presence:user:${userId}`,
  activity: (userId: string) => `presence:activity:${userId}`,
  idle: (userId: string) => `presence:idle:${userId}`,
  manual: (userId: string) => `presence:manual:${userId}`,
  published: (userId: string) => `presence:published:${userId}`,
  spotify: (userId: string) => `presence:spotify:${userId}`,
  activityPublished: (userId: string) => `presence:activity-published:${userId}`,
  lock: (name: string) => `presence:lock:${name}`,
  active: "presence:active",
};

// Incrementa y renueva el TTL en una sola operacion atomica.
const INCR_WITH_TTL = `local n = redis.call('incr', KEYS[1]) redis.call('expire', KEYS[1], ARGV[1]) return n`;
// Decrementa; al llegar a cero borra conexiones, elección manual e inactividad.
const DECR_FLOOR = `local n = redis.call('decr', KEYS[1]) if n <= 0 then redis.call('del', KEYS[1], KEYS[2], KEYS[3]) return 0 end return n`;
// Actividad nueva: guarda el instante y quita la marca de inactivo.
const TOUCH = `redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[2]) redis.call('del', KEYS[2]) return 1`;
// Inactivo solo si tiene conexiones, no esta ya marcado y su ultima actividad es anterior al corte.
const MARK_IDLE = `
if redis.call('exists', KEYS[1]) == 0 then return 0 end
if redis.call('exists', KEYS[3]) == 1 then return 0 end
local last = tonumber(redis.call('get', KEYS[2]) or '0')
if last < tonumber(ARGV[1]) then
  redis.call('set', KEYS[3], '1', 'EX', ARGV[2])
  return 1
end
return 0`;
// Lee el ultimo publicado y lo reemplaza, en una sola operacion.
const SWAP_PUBLISHED = `local prev = redis.call('get', KEYS[1]) redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[2]) return prev or ''`;
// Igual, pero con null borra la clave (la actividad dejo de existir).
const SWAP_ACTIVITY_PUBLISHED = `
local prev = redis.call('get', KEYS[1])
if ARGV[1] == '' then redis.call('del', KEYS[1]) else redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[2]) end
return prev or ''`;
const ACQUIRE_LOCK = `if redis.call('set', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 1 end return 0`;
const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

const ttl = () => String(config.presence.keyTtlSeconds);
const activityTtl = () => String(config.spotify.activityTtlSeconds);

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
    const client = await this.ready();
    const count = Number(await client.eval(INCR_WITH_TTL, { keys: [keys.count(userId)], arguments: [ttl()] }));
    if (count === 1) await client.sAdd(keys.active, userId);
    return count;
  }

  async disconnect(userId: string) {
    const client = await this.ready();
    const count = Number(
      await client.eval(DECR_FLOOR, {
        keys: [keys.count(userId), keys.manual(userId), keys.idle(userId)],
        arguments: [],
      }),
    );
    if (count === 0) await client.sRem(keys.active, userId);
    return count;
  }

  async touch(userId: string, atMs: number) {
    await (await this.ready()).eval(TOUCH, {
      keys: [keys.activity(userId), keys.idle(userId)],
      arguments: [String(atMs), ttl()],
    });
  }

  async markIdleIfInactive(userId: string, cutoffMs: number) {
    const result = await (await this.ready()).eval(MARK_IDLE, {
      keys: [keys.count(userId), keys.activity(userId), keys.idle(userId)],
      arguments: [String(cutoffMs), ttl()],
    });
    return Number(result) === 1;
  }

  async setManual(userId: string, choice: ManualChoice | null) {
    const client = await this.ready();
    if (choice === null) await client.del(keys.manual(userId));
    else await client.set(keys.manual(userId), choice, { EX: config.presence.keyTtlSeconds });
  }

  async readStates(userIds: string[]) {
    if (userIds.length === 0) return {};
    const client = await this.ready();
    const [counts, manuals, idles] = await Promise.all([
      client.mGet(userIds.map(keys.count)),
      client.mGet(userIds.map(keys.manual)),
      client.mGet(userIds.map(keys.idle)),
    ]);
    const states: Record<string, PresenceState> = {};
    userIds.forEach((id, index) => {
      const manual = manuals[index];
      states[id] = {
        connections: Number(counts[index] ?? 0),
        manual: manual === "dnd" || manual === "invisible" ? manual : null,
        idle: idles[index] === "1",
      };
    });
    return states;
  }

  async listActive() {
    return (await this.ready()).sMembers(keys.active);
  }

  async forgetActive(userId: string) {
    await (await this.ready()).sRem(keys.active, userId);
  }

  async swapPublished(userId: string, status: string) {
    const prev = await (await this.ready()).eval(SWAP_PUBLISHED, {
      keys: [keys.published(userId)],
      arguments: [status, ttl()],
    });
    return typeof prev === "string" && prev !== "" ? prev : null;
  }

  async writeActivity(userId: string, activity: UserActivity | null) {
    const client = await this.ready();
    if (activity === null) {
      await client.del(keys.spotify(userId));
      return;
    }
    await client.set(keys.spotify(userId), JSON.stringify(activity), { EX: config.spotify.activityTtlSeconds });
  }

  async readActivity(userId: string) {
    const raw = await (await this.ready()).get(keys.spotify(userId));
    return parseActivity(typeof raw === "string" ? raw : null);
  }

  async readActivities(userIds: string[]) {
    if (userIds.length === 0) return {};
    const raw = await (await this.ready()).mGet(userIds.map(keys.spotify));
    const activities: Record<string, UserActivity | null> = {};
    userIds.forEach((id, index) => {
      activities[id] = parseActivity(raw[index] ?? null);
    });
    return activities;
  }

  async swapPublishedActivity(userId: string, signature: string | null) {
    const prev = await (await this.ready()).eval(SWAP_ACTIVITY_PUBLISHED, {
      keys: [keys.activityPublished(userId)],
      arguments: [signature ?? "", ttl()],
    });
    return typeof prev === "string" && prev !== "" ? prev : null;
  }

  async acquirePollLock(name: string, owner: string, ttlMs: number) {
    const result = await (await this.ready()).eval(ACQUIRE_LOCK, {
      keys: [keys.lock(name)],
      arguments: [owner, String(ttlMs)],
    });
    return Number(result) === 1;
  }

  async releasePollLock(name: string, owner: string) {
    await (await this.ready()).eval(RELEASE_LOCK, {
      keys: [keys.lock(name)],
      arguments: [owner],
    });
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
  private readonly activity = new Map<string, number>();
  private readonly idle = new Set<string>();
  private readonly manual = new Map<string, ManualChoice>();
  private readonly published = new Map<string, string>();
  private readonly activities = new Map<string, UserActivity>();
  private readonly activityPublished = new Map<string, string>();
  private readonly locks = new Map<string, { owner: string; expiresAt: number }>();
  private readonly active = new Set<string>();

  async connect(userId: string) {
    const next = (this.counts.get(userId) ?? 0) + 1;
    this.counts.set(userId, next);
    if (next === 1) this.active.add(userId);
    return next;
  }

  async disconnect(userId: string) {
    const next = Math.max((this.counts.get(userId) ?? 0) - 1, 0);
    if (next === 0) {
      this.counts.delete(userId);
      this.manual.delete(userId);
      this.idle.delete(userId);
      this.active.delete(userId);
    } else {
      this.counts.set(userId, next);
    }
    return next;
  }

  async touch(userId: string, atMs: number) {
    this.activity.set(userId, atMs);
    this.idle.delete(userId);
  }

  async markIdleIfInactive(userId: string, cutoffMs: number) {
    if (!this.counts.has(userId) || this.idle.has(userId)) return false;
    if ((this.activity.get(userId) ?? 0) >= cutoffMs) return false;
    this.idle.add(userId);
    return true;
  }

  async setManual(userId: string, choice: ManualChoice | null) {
    if (choice === null) this.manual.delete(userId);
    else this.manual.set(userId, choice);
  }

  async readStates(userIds: string[]) {
    const states: Record<string, PresenceState> = {};
    for (const id of userIds) {
      states[id] = {
        connections: this.counts.get(id) ?? 0,
        manual: this.manual.get(id) ?? null,
        idle: this.idle.has(id),
      };
    }
    return states;
  }

  async listActive() {
    return [...this.active];
  }

  async forgetActive(userId: string) {
    this.active.delete(userId);
  }

  async swapPublished(userId: string, status: string) {
    const prev = this.published.get(userId) ?? null;
    this.published.set(userId, status);
    return prev;
  }

  async writeActivity(userId: string, activity: UserActivity | null) {
    if (activity === null) this.activities.delete(userId);
    else this.activities.set(userId, activity);
  }

  async readActivity(userId: string) {
    return this.activities.get(userId) ?? null;
  }

  async readActivities(userIds: string[]) {
    const activities: Record<string, UserActivity | null> = {};
    for (const id of userIds) activities[id] = this.activities.get(id) ?? null;
    return activities;
  }

  async swapPublishedActivity(userId: string, signature: string | null) {
    const prev = this.activityPublished.get(userId) ?? null;
    if (signature === null) this.activityPublished.delete(userId);
    else this.activityPublished.set(userId, signature);
    return prev;
  }

  async acquirePollLock(name: string, owner: string, ttlMs: number) {
    const current = this.locks.get(name);
    if (current && current.expiresAt > Date.now()) return false;
    this.locks.set(name, { owner, expiresAt: Date.now() + ttlMs });
    return true;
  }

  async releasePollLock(name: string, owner: string) {
    if (this.locks.get(name)?.owner === owner) this.locks.delete(name);
  }

  async ping() {
    /* siempre disponible */
  }

  async close() {
    /* nada que cerrar */
  }
}
