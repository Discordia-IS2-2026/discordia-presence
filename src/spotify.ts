import { config } from "./config";
import { UserActivity } from "./domain";

//Lo que devuelve GET /v1/me/player/currently-playing.
export interface SpotifyTrack {
  title: string;
  artist: string | null;
  album: string | null;
  albumArtUrl: string | null;
  trackUrl: string | null;
  isPlaying: boolean;
}

export class SpotifyApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "SpotifyApiError";
  }
}

export interface SpotifyClient {
  fetchCurrentlyPlaying(accessToken: string): Promise<SpotifyTrack | null>;
}

function pickImage(images: unknown): string | null {
  if (!Array.isArray(images)) return null;
  //Spotify devuelve las imagenes de mayor a menor resolucion.
  for (const image of images) {
    const url = (image as { url?: unknown } | null)?.url;
    if (typeof url === "string" && url) return url;
  }
  return null;
}

function joinNames(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const names = value
    .map((entry) => (entry as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0);
  return names.length > 0 ? names.join(", ") : null;
}

const optionalString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

//Traduce el payload de Spotify al contrato de Discordia. Devuelve null si no
//hay nada sonando, si es un anuncio o si el item no tiene titulo.
export function toSpotifyTrack(body: unknown): SpotifyTrack | null {
  if (!body || typeof body !== "object") return null;
  const payload = body as {
    is_playing?: unknown;
    currently_playing_type?: unknown;
    item?: Record<string, unknown> | null;
  };
  const item = payload.item;
  if (!item || typeof item !== "object") return null;
  if (payload.currently_playing_type === "ad") return null;

  const title = optionalString(item.name);
  if (!title) return null;

  const type = item.type;
  const isEpisode = type === "episode";
  const albumObject = item.album as { name?: unknown; images?: unknown } | null | undefined;
  const showObject = item.show as { name?: unknown; images?: unknown } | null | undefined;
  const externalUrls = item.external_urls as { spotify?: unknown } | null | undefined;

  return {
    title,
    artist: joinNames(item.artists) ?? optionalString(showObject?.name),
    album: isEpisode ? null : optionalString(albumObject?.name),
    albumArtUrl: pickImage(isEpisode ? showObject?.images : albumObject?.images),
    trackUrl: optionalString(externalUrls?.spotify),
    isPlaying: payload.is_playing === true,
  };
}

export class HttpSpotifyClient implements SpotifyClient {
  constructor(
    private readonly baseUrl = config.spotify.apiBaseUrl,
    private readonly timeoutMs = config.spotify.requestTimeoutMs,
  ) {}

  async fetchCurrentlyPlaying(accessToken: string): Promise<SpotifyTrack | null> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/me/player/currently-playing`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new SpotifyApiError(`No se pudo contactar a Spotify: ${(err as Error).message}`, 0);
    }

    if (response.status === 204) return null;
    if (response.status === 401) throw new SpotifyApiError("access token vencido", 401);
    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after"));
      throw new SpotifyApiError(
        "Spotify limitó las consultas",
        429,
        Number.isFinite(retry) && retry > 0 ? retry : null,
      );
    }
    if (!response.ok) {
      throw new SpotifyApiError(`Spotify devolvió ${response.status}`, response.status);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SpotifyApiError("Spotify devolvió una respuesta inválida", response.status);
    }
    return toSpotifyTrack(body);
  }
}

//Completa el track con el instante del sondeo para el contrato de actividad.
export function toActivity(track: SpotifyTrack, now = new Date()): UserActivity {
  return { kind: "spotify", ...track, updatedAt: now.toISOString() };
}
