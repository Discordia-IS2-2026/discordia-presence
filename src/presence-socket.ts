import type { Server as HttpServer } from "http";
import { Server as IOServer, Socket } from "socket.io";
import { verifyAccessToken } from "./auth";
import { config } from "./config";
import { PresenceStatus, statusFor, UUID_RE, watchRoom } from "./domain";
import { loggerFor } from "./logger";
import { tokensMatch } from "./internal-auth";
import type { PresenceStore } from "./presence-store";

const log = loggerFor("presence-socket");

export const SOCKET_PATH = "/presence-socket";

export interface SubscribeAck {
  //Snapshot actual de cada usuario pedido: es la verdad a la que se aplican
  //los deltas posteriores (y la que repara lo perdido si se desconecto).
  users: Record<string, PresenceStatus>;
}

export interface PresenceChangedEvent {
  userId: string;
  status: PresenceStatus;
  occurredAt: string;
}

//Protocolo "snapshot + deltas":
//cliente -> presence:subscribe {userIds}   (ack = snapshot)
//cliente -> presence:unsubscribe {userIds}
//servidor -> presence:changed {userId, status, occurredAt}  (deltas)
//Conectarse al socket marca "en linea" al usuario (CA1); cuando cierra su ultima
//conexion, el delta "offline" avisa a quienes lo miran (CA4).
export class PresenceSocket {
  private io: IOServer | null = null;

  constructor(private readonly store: PresenceStore) {}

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

  private onConnection(socket: Socket): void {
    const userId = socket.data.userId as string;
    log.debug({ socketId: socket.id }, "cliente de presencia conectado");
    void this.markConnected(userId);

    socket.on("presence:subscribe", (msg: unknown, ack?: (res: SubscribeAck | { error: string }) => void) => {
      void this.subscribe(socket, msg, typeof ack === "function" ? ack : () => undefined);
    });

    socket.on("presence:unsubscribe", (msg: unknown, ack?: () => void) => {
      const ids = (msg as { userIds?: unknown } | null)?.userIds;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") void socket.leave(watchRoom(id));
      if (typeof ack === "function") ack();
    });

    socket.on("disconnect", () => {
      void this.markDisconnected(userId);
    });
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
      const counts = await this.store.getConnections(userIds);
      for (const id of userIds) await socket.join(watchRoom(id));
      const users: Record<string, PresenceStatus> = {};
      for (const id of userIds) users[id] = statusFor(counts[id] ?? 0);
      reply({ users });
    } catch (err) {
      log.error({ err }, "no se pudo leer la presencia");
      reply({ error: "presencia no disponible" });
    }
  }

  private async markConnected(userId: string): Promise<void> {
    try {
      const connections = await this.store.connect(userId);
      if (connections === 1) this.emitChange(userId, "online");
    } catch (err) {
      log.error({ err, userId }, "no se pudo registrar la conexion de presencia");
    }
  }

  private async markDisconnected(userId: string): Promise<void> {
    try {
      const connections = await this.store.disconnect(userId);
      if (connections === 0) this.emitChange(userId, "offline");
    } catch (err) {
      log.error({ err, userId }, "no se pudo registrar la desconexion de presencia");
    }
  }

  //Llega a todas las instancias gracias al redis-adapter: quien mira la presencia
  //de este usuario la recibe aunque su socket este en otra instancia.
  private emitChange(userId: string, status: PresenceStatus): void {
    const event: PresenceChangedEvent = { userId, status, occurredAt: new Date().toISOString() };
    this.io?.to(watchRoom(userId)).emit("presence:changed", event);
  }

  async close(): Promise<void> {
    await this.io?.close();
  }
}
