import type { Server as HttpServer } from "http";
import { Server as IOServer, Socket } from "socket.io";
import { verifyAccessToken } from "./auth";
import { config } from "./config";
import {
  activitySignature,
  PresenceStatus,
  showsActivity,
  STATUS_CHOICES,
  StatusChoice,
  UserActivity,
  UUID_RE,
  visibleStatus,
  watchRoom,
} from "./domain";
import { loggerFor } from "./logger";
import { tokensMatch } from "./internal-auth";
import type { PresenceStore } from "./presence-store";

const log = loggerFor("presence-socket");

export const SOCKET_PATH = "/presence-socket";

export interface SubscribeAck {
  //Snapshot actual de cada usuario pedido: es la verdad a la que se aplican
  //los deltas posteriores (y la que repara lo perdido si se desconecto).
  users: Record<string, PresenceStatus>;
  //Actividad visible en el snapshot. Opcional para que un cliente viejo que no
  //la conoce siga funcionando (solo la ignora).
  activities?: Record<string, UserActivity>;
}

export interface PresenceChangedEvent {
  userId: string;
  status: PresenceStatus;
  occurredAt: string;
}

export interface PresenceActivityChangedEvent {
  userId: string;
  //null: dejo de escuchar (o quedo invisible/desconectado).
  activity: UserActivity | null;
  occurredAt: string;
}

export interface PresenceSocketOptions {
  //Reloj inyectable para tests.
  now?: () => number;
  idleTimeoutMs?: number;
}

//Protocolo "snapshot + deltas":
//cliente -> presence:subscribe {userIds}        (ack = snapshot)
//cliente -> presence:unsubscribe {userIds}
//cliente -> presence:activity                   (heartbeat de actividad, CA2)
//cliente -> presence:set-status {status}        (auto | dnd | invisible, CA3)
//servidor -> presence:changed {userId, status, occurredAt}  (deltas, solo si cambia)
//servidor -> presence:activity-changed {userId, activity, occurredAt} (si cambia)
//
//Toda mutacion recalcula el estado visible con visibleStatus() y publica un delta
//unicamente si cambio respecto del ultimo publicado.
export class PresenceSocket {
  private io: IOServer | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  //Trabajo en curso (conexiones, desconexiones, sweeps): close() espera a que termine.
  private readonly pending = new Set<Promise<unknown>>();
  private readonly now: () => number;
  private readonly idleTimeoutMs: number;

  constructor(private readonly store: PresenceStore, options: PresenceSocketOptions = {}) {
    this.now = options.now ?? Date.now;
    this.idleTimeoutMs = options.idleTimeoutMs ?? config.presence.idleTimeoutMs;
  }

  async attach(httpServer: HttpServer, adapter?: Parameters<IOServer["adapter"]>[0]): Promise<IOServer> {
    const io = new IOServer(httpServer, {
      path: SOCKET_PATH,
      //El gateway solo autentica el upgrade de WebSocket: sin long-polling no hay
      //sticky sessions que resolver cuando haya varias instancias.
      transports: ["websocket"],
      cors: config.corsAllowedOrigins.length > 0 ? { origin: config.corsAllowedOrigins } : undefined,
    });
    if (adapter) io.adapter(adapter);
    this.io = io;

    io.use((socket, next) => {
      try {
        if (config.internalServiceToken) {
          const received = socket.handshake.headers["x-internal-token"];
          if (!tokensMatch(typeof received === "string" ? received : undefined, config.internalServiceToken)) {
            return next(new Error("unauthorized"));
          }
        }
        const token: unknown = socket.handshake.auth?.token;
        if (typeof token !== "string") return next(new Error("unauthorized"));
        socket.data.userId = verifyAccessToken(token).userId;
        next();
      } catch {
        next(new Error("unauthorized"));
      }
    });

    io.on("connection", (socket) => this.onConnection(socket));
    return io;
  }

  //CA2: revisa periodicamente quien supero el umbral de inactividad. Corre en
  //todas las instancias: la transicion es atomica, asi que solo una publica el delta.
  startIdleSweeper(intervalMs: number): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.track(this.sweepIdle().catch((err) => log.error({ err }, "fallo el sweeper de inactividad")));
    }, intervalMs);
    this.sweepTimer.unref();
  }

  async sweepIdle(): Promise<void> {
    const cutoff = this.now() - this.idleTimeoutMs;
    const ids = await this.store.listActive();
    const states = await this.store.readStates(ids);
    for (const id of ids) {
      try {
        if ((states[id]?.connections ?? 0) === 0) {
          //Obsoleto (la instancia murio sin cerrar sus conexiones): se corrige.
          await this.store.forgetActive(id);
          await this.refresh(id);
        } else if (await this.store.markIdleIfInactive(id, cutoff)) {
          await this.refresh(id);
        }
      } catch (err) {
        log.error({ err, userId: id }, "no se pudo revisar la inactividad");
      }
    }
  }

  private onConnection(socket: Socket): void {
    const userId = socket.data.userId as string;
    log.debug({ socketId: socket.id }, "cliente de presencia conectado");
    this.track(this.markConnected(userId));

    socket.on("presence:subscribe", (msg: unknown, ack?: (res: SubscribeAck | { error: string }) => void) => {
      this.track(this.subscribe(socket, msg, typeof ack === "function" ? ack : () => undefined));
    });

    socket.on("presence:unsubscribe", (msg: unknown, ack?: () => void) => {
      const ids = (msg as { userIds?: unknown } | null)?.userIds;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") void socket.leave(watchRoom(id));
      if (typeof ack === "function") ack();
    });

    socket.on("presence:activity", () => {
      this.track(this.markActive(userId));
    });

    socket.on("presence:set-status", (msg: unknown, ack?: (res: { status: StatusChoice } | { error: string }) => void) => {
      this.track(this.setStatus(userId, msg, typeof ack === "function" ? ack : () => undefined));
    });

    socket.on("disconnect", () => {
      this.track(this.markDisconnected(userId));
    });
  }

  private track(work: Promise<unknown>): void {
    this.pending.add(work);
    work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work),
    );
  }

  private async subscribe(
    socket: Socket,
    msg: unknown,
    reply: (res: SubscribeAck | { error: string }) => void,
  ): Promise<void> {
    const ids = (msg as { userIds?: unknown } | null)?.userIds;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > config.presence.maxSubscribeIds ||
      !ids.every((id) => typeof id === "string" && UUID_RE.test(id))
    ) {
      return reply({ error: "userIds inválido" });
    }
    const userIds = [...new Set(ids as string[])];

    try {
      const [states, storedActivities] = await Promise.all([
        this.store.readStates(userIds),
        this.store.readActivities(userIds),
      ]);
      for (const id of userIds) await socket.join(watchRoom(id));
      const users: Record<string, PresenceStatus> = {};
      const activities: Record<string, UserActivity> = {};
      for (const id of userIds) {
        const state = states[id] ?? { connections: 0, manual: null, idle: false };
        const status = visibleStatus(state);
        users[id] = status;
        const activity = storedActivities[id];
        if (activity && showsActivity(status)) activities[id] = activity;
      }
      reply({ users, activities });
    } catch (err) {
      log.error({ err }, "no se pudo leer la presencia");
      reply({ error: "presencia no disponible" });
    }
  }

  private async setStatus(
    userId: string,
    msg: unknown,
    reply: (res: { status: StatusChoice } | { error: string }) => void,
  ): Promise<void> {
    const choice = (msg as { status?: unknown } | null)?.status;
    if (!STATUS_CHOICES.includes(choice as StatusChoice)) return reply({ error: "status inválido" });
    const status = choice as StatusChoice;
    try {
      await this.store.setManual(userId, status === "auto" ? null : status);
      await this.refresh(userId);
      reply({ status });
    } catch (err) {
      log.error({ err, userId }, "no se pudo cambiar el estado");
      reply({ error: "presencia no disponible" });
    }
  }

  private async markConnected(userId: string): Promise<void> {
    try {
      await this.store.connect(userId);
      await this.store.touch(userId, this.now());
      await this.refresh(userId);
    } catch (err) {
      log.error({ err, userId }, "no se pudo registrar la conexion de presencia");
    }
  }

  private async markDisconnected(userId: string): Promise<void> {
    try {
      const remaining = await this.store.disconnect(userId);
      if (remaining === 0) await this.store.writeActivity(userId, null);
      await this.refresh(userId);
    } catch (err) {
      log.error({ err, userId }, "no se pudo registrar la desconexion de presencia");
    }
  }

  private async markActive(userId: string): Promise<void> {
    try {
      await this.store.touch(userId, this.now());
      await this.refresh(userId);
    } catch (err) {
      log.error({ err, userId }, "no se pudo registrar la actividad");
    }
  }

  //Recalcula el estado visible y publica el delta solo si cambió.
  private async refresh(userId: string): Promise<void> {
    const states = await this.store.readStates([userId]);
    const next = visibleStatus(states[userId]);
    const prev = await this.store.swapPublished(userId, next);
    if (prev !== next) this.emitChange(userId, next);
    //La actividad acompana al estado: invisible/offline la ocultan, volver a un
    //estado visible la muestra de nuevo sin esperar al proximo sondeo.
    await this.syncActivityVisibility(userId, next);
  }

  //Publica la actividad que acaba de guardar el sondeo de Spotify.
  async publishActivity(userId: string, activity: UserActivity | null): Promise<void> {
    try {
      await this.swapAndEmitActivity(userId, activity);
    } catch (err) {
      log.error({ err, userId }, "no se pudo publicar la actividad");
    }
  }

  private async syncActivityVisibility(userId: string, status: PresenceStatus): Promise<void> {
    const stored = await this.store.readActivity(userId);
    await this.swapAndEmitActivity(userId, showsActivity(status) ? stored : null);
  }

  //Solo emite si la firma cambió: el sondeo corre cada 30 s y la misma cancion
  //no debe generar un delta en cada vuelta.
  private async swapAndEmitActivity(userId: string, activity: UserActivity | null): Promise<void> {
    const signature = activity ? activitySignature(activity) : null;
    const prev = await this.store.swapPublishedActivity(userId, signature);
    if (prev !== signature) this.emitActivityChange(userId, activity);
  }

  //Llega a todas las instancias gracias al redis-adapter: quien mira la presencia
  //de este usuario la recibe aunque su socket este en otra instancia.
  private emitChange(userId: string, status: PresenceStatus): void {
    const event: PresenceChangedEvent = { userId, status, occurredAt: new Date().toISOString() };
    this.io?.to(watchRoom(userId)).emit("presence:changed", event);
  }

  private emitActivityChange(userId: string, activity: UserActivity | null): void {
    const event: PresenceActivityChangedEvent = {
      userId,
      activity,
      occurredAt: new Date().toISOString(),
    };
    this.io?.to(watchRoom(userId)).emit("presence:activity-changed", event);
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    //Cerrar el io dispara los 'disconnect': se espera su trabajo antes de soltar Redis.
    await this.io?.close();
    await Promise.allSettled([...this.pending]);
  }
}
