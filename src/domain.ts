export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

//Estado que ven OTROS usuarios.
export type PresenceStatus = "online" | "idle" | "dnd" | "offline";

//Elección manual del usuario. null = automático (online / idle según actividad).
export type ManualChoice = "dnd" | "invisible";

//Lo que el cliente puede pedir con presence:set-status.
export type StatusChoice = "auto" | ManualChoice;
export const STATUS_CHOICES: readonly StatusChoice[] = ["auto", "dnd", "invisible"];

export interface PresenceState {
  connections: number;
  manual: ManualChoice | null;
  idle: boolean;
}

//Regla de estado efectivo (CA1, CA2, CA3):
//- sin conexiones                      -> offline (CA1/CA4)
//- invisible                           -> offline para los demas, pero sigue conectado
//- no molestar                         -> dnd (no lo pisa la inactividad)
//- inactivo por el umbral configurado  -> idle (CA2)
//- resto                               -> online (CA1)
export function visibleStatus(state: PresenceState): PresenceStatus {
  if (state.connections <= 0) return "offline";
  if (state.manual === "invisible") return "offline";
  if (state.manual === "dnd") return "dnd";
  return state.idle ? "idle" : "online";
}

//Actividad enriquecida: por ahora, lo que el usuario escucha en Spotify.
//Se muestra solo junto a un estado visible (online/idle/dnd), nunca en invisible/offline.
export interface SpotifyActivity {
  kind: "spotify";
  title: string;
  artist: string | null;
  album: string | null;
  albumArtUrl: string | null;
  trackUrl: string | null;
  isPlaying: boolean;
  //Se actualiza en cada sondeo aunque la cancion no cambie; no forma parte de la
  //firma que decide si hay que emitir un delta (ver activitySignature).
  updatedAt: string;
}

export type UserActivity = SpotifyActivity;

//Firma estable: dos sondeos de la misma cancion no generan un delta nuevo.
export function activitySignature(activity: UserActivity): string {
  return JSON.stringify([
    activity.kind,
    activity.title,
    activity.artist,
    activity.album,
    activity.albumArtUrl,
    activity.trackUrl,
    activity.isPlaying,
  ]);
}

//Valida lo que vino de Redis (pudo quedar de una version anterior o corrupto).
export function parseActivity(raw: string | null): UserActivity | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<UserActivity> | null;
    if (!value || typeof value !== "object") return null;
    if (value.kind !== "spotify") return null;
    if (typeof value.title !== "string" || value.title === "") return null;
    const optional = (field: unknown) => (typeof field === "string" ? field : null);
    return {
      kind: "spotify",
      title: value.title,
      artist: optional(value.artist),
      album: optional(value.album),
      albumArtUrl: optional(value.albumArtUrl),
      trackUrl: optional(value.trackUrl),
      isPlaying: value.isPlaying === true,
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

//La actividad solo se muestra a los demas si el estado visible no es offline
//(offline incluye "sin conexiones" e "invisible").
export function showsActivity(status: PresenceStatus): boolean {
  return status !== "offline";
}

//Room de Socket.IO con los suscriptores que miran la presencia de un usuario.
export const watchRoom = (userId: string) => `presence:watch:${userId}`;
