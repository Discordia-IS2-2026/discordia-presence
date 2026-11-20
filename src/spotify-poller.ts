import { randomUUID } from "crypto";
import { config } from "./config";
import { showsActivity, UserActivity, visibleStatus } from "./domain";
import { loggerFor } from "./logger";
import type { PresenceStore } from "./presence-store";
import { SpotifyApiError, SpotifyClient, toActivity } from "./spotify";
import type { SpotifyToken, UsersClient } from "./users-client";

const log = loggerFor("spotify-poller");

export interface SpotifyActivityPollerOptions {
  store: PresenceStore;
  users: UsersClient;
  spotify: SpotifyClient;
  //Publica el cambio (lo implementa PresenceSocket: deduplica y emite el delta).
  onActivity: (userId: string, activity: UserActivity | null) => void | Promise<void>;
  pollIntervalMs?: number;
  pollLockTtlMs?: number;
  batchSize?: number;
  now?: () => Date;
}

//Sondea Spotify por los usuarios conectados y guarda su actividad en Redis.
//Corre en todas las instancias, pero un lock hace que solo una consulte a
//Spotify por vuelta: las demas solo atienden sus sockets.
export class SpotifyActivityPoller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly pollIntervalMs: number;
  private readonly pollLockTtlMs: number;
  private readonly batchSize: number;
  private readonly now: () => Date;

  constructor(private readonly options: SpotifyActivityPollerOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? config.spotify.pollIntervalMs;
    this.pollLockTtlMs = options.pollLockTtlMs ?? config.spotify.pollLockTtlMs;
    this.batchSize = options.batchSize ?? config.spotify.batchSize;
    this.now = options.now ?? (() => new Date());
  }

  start(intervalMs = this.pollIntervalMs): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const work = this.tick();
      this.pending.add(work);
      void work.finally(() => this.pending.delete(work));
    }, intervalMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.running) return; // una vuelta lenta no se solapa con la siguiente
    this.running = true;
    try {
      await this.pollOnce();
    } catch (err) {
      log.error({ err }, "falló el sondeo de Spotify");
    } finally {
      this.running = false;
    }
  }

  //Una vuelta completa. Es publica para los tests (sin esperar el intervalo).
  async pollOnce(): Promise<void> {
    const owner = randomUUID();
    if (!(await this.options.store.acquirePollLock("spotify", owner, this.pollLockTtlMs))) {
      return; // otra instancia esta sondeando ahora
    }
    try {
      await this.pollVisibleUsers();
    } finally {
      await this.options.store.releasePollLock("spotify", owner);
    }
  }

  private async pollVisibleUsers(): Promise<void> {
    const { store, users } = this.options;
    const active = await store.listActive();
    if (active.length === 0) return;

    //Invisible/offline no expone actividad: ni siquiera se consulta Spotify.
    const states = await store.readStates(active);
    const visible = active.filter((id) => showsActivity(visibleStatus(states[id])));

    for (let offset = 0; offset < visible.length; offset += this.batchSize) {
      const batch = visible.slice(offset, offset + this.batchSize);
      let tokens: SpotifyToken[];
      try {
        tokens = await users.fetchSpotifyTokens(batch);
      } catch (err) {
        //users caido: se conserva la ultima actividad (su TTL la hara expirar).
        log.warn({ err }, "no se pudieron obtener los tokens de Spotify");
        continue;
      }

      const byUser = new Map(tokens.map((token) => [token.userId, token]));
      for (const userId of batch) {
        const token = byUser.get(userId);
        try {
          await this.syncUser(userId, token);
        } catch (err) {
          log.error({ err, userId }, "no se pudo actualizar la actividad del usuario");
        }
      }
    }
  }

  private async syncUser(userId: string, token: SpotifyToken | undefined): Promise<void> {
    if (
      !token ||
      token.status !== "active" ||
      !token.showActivity ||
      !token.accessToken
    ) {
      await this.apply(userId, null);
      return;
    }
    const activity = await this.fetchActivity(userId, token.accessToken);
    if (activity !== undefined) await this.apply(userId, activity);
  }

  //undefined = no tocar la ultima actividad (falla temporal de Spotify).
  private async fetchActivity(
    userId: string,
    accessToken: string,
  ): Promise<UserActivity | null | undefined> {
    try {
      const track = await this.options.spotify.fetchCurrentlyPlaying(accessToken);
      return track ? toActivity(track, this.now()) : null;
    } catch (err) {
      if (!(err instanceof SpotifyApiError)) throw err;
      return this.handleSpotifyError(userId, accessToken, err);
    }
  }

  private async handleSpotifyError(
    userId: string,
    accessToken: string,
    err: SpotifyApiError,
  ): Promise<UserActivity | null | undefined> {
    if (err.statusCode === 401) {
      //El access token cacheado vencio antes de lo previsto: se pide uno nuevo.
      const refreshed = await this.refreshToken(userId);
      if (!refreshed || refreshed.status !== "active" || !refreshed.accessToken) return null;
      if (refreshed.accessToken === accessToken) return null;
      try {
        const track = await this.options.spotify.fetchCurrentlyPlaying(refreshed.accessToken);
        return track ? toActivity(track, this.now()) : null;
      } catch (retryErr) {
        if (retryErr instanceof SpotifyApiError && retryErr.statusCode === 401) {
          await this.report(userId, "needs_reauth", "Spotify rechazó el token renovado.");
          return null;
        }
        if (retryErr instanceof SpotifyApiError && retryErr.statusCode === 403) {
          await this.report(userId, "error", "Spotify rechazó la consulta (403).");
          return null;
        }
        log.warn({ err: retryErr, userId }, "Spotify falló al reintentar");
        return undefined;
      }
    }

    if (err.statusCode === 403) {
      //Cuenta restringida o sin permisos: la conexion queda marcada para reconectar.
      await this.report(userId, "error", "Spotify rechazó la consulta (403).");
      return null;
    }
    if (err.statusCode === 429) {
      log.warn({ userId, retryAfter: err.retryAfterSeconds }, "Spotify limitó las consultas");
      return undefined;
    }
    if (err.statusCode === 0) {
      log.warn({ err, userId }, "Spotify no respondió");
      return undefined;
    }
    log.warn({ err, userId }, "Spotify devolvió un error inesperado");
    return undefined;
  }

  private async refreshToken(userId: string): Promise<SpotifyToken | null> {
    try {
      return await this.options.users.refreshSpotifyToken(userId);
    } catch (err) {
      log.warn({ err, userId }, "no se pudo renovar el token de Spotify");
      return null;
    }
  }

  private async report(
    userId: string,
    status: "needs_reauth" | "error",
    error: string,
  ): Promise<void> {
    try {
      await this.options.users.reportSpotifyStatus(userId, status, error);
    } catch (err) {
      log.warn({ err, userId }, "no se pudo reportar el estado de Spotify");
    }
  }

  private async apply(userId: string, activity: UserActivity | null): Promise<void> {
    await this.options.store.writeActivity(userId, activity);
    await this.options.onActivity(userId, activity);
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.pending]);
  }
}
