import { config } from "./config";

//Contrato de POST /internal/spotify/tokens de discordia-users.
export type SpotifyConnectionStatus = "active" | "needs_reauth" | "error" | "missing";

export interface SpotifyToken {
  userId: string;
  accessToken: string | null;
  status: SpotifyConnectionStatus;
  showActivity: boolean;
}

export interface UsersClient {
  fetchSpotifyTokens(userIds: string[]): Promise<SpotifyToken[]>;
  //Fuerza un access token nuevo (p. ej. tras un 401 de Spotify).
  refreshSpotifyToken(userId: string): Promise<SpotifyToken>;
  //Le avisa a users que Spotify rechazo la conexion.
  reportSpotifyStatus(
    userId: string,
    status: Exclude<SpotifyConnectionStatus, "missing">,
    error: string | null,
  ): Promise<void>;
}

export class UsersServiceError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = "UsersServiceError";
  }
}

interface RawToken {
  user_id: string;
  access_token: string | null;
  status: SpotifyConnectionStatus;
  show_activity: boolean;
}

function toToken(raw: RawToken): SpotifyToken {
  return {
    userId: raw.user_id,
    accessToken: typeof raw.access_token === "string" ? raw.access_token : null,
    status: raw.status,
    showActivity: raw.show_activity === true,
  };
}

export class HttpUsersClient implements UsersClient {
  constructor(
    private readonly baseUrl = config.usersServiceUrl,
    private readonly internalToken: string | undefined = config.internalServiceToken,
    private readonly timeoutMs = config.spotify.requestTimeoutMs,
  ) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.internalToken) headers["x-internal-token"] = this.internalToken;

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new UsersServiceError(
        `No se pudo contactar a discordia-users: ${(err as Error).message}`,
        0,
      );
    }

    if (!response.ok) {
      throw new UsersServiceError(
        `discordia-users devolvió ${response.status}`,
        response.status,
      );
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  async fetchSpotifyTokens(userIds: string[]): Promise<SpotifyToken[]> {
    const body = await this.post<{ tokens: RawToken[] }>("/internal/spotify/tokens", {
      user_ids: userIds,
    });
    return (body.tokens ?? []).map(toToken);
  }

  async refreshSpotifyToken(userId: string): Promise<SpotifyToken> {
    const body = await this.post<RawToken>("/internal/spotify/refresh", { user_id: userId });
    return toToken(body);
  }

  async reportSpotifyStatus(
    userId: string,
    status: Exclude<SpotifyConnectionStatus, "missing">,
    error: string | null,
  ): Promise<void> {
    await this.post("/internal/spotify/status", { user_id: userId, status, error });
  }
}
