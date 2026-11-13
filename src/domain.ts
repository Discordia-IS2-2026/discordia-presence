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

//Room de Socket.IO con los suscriptores que miran la presencia de un usuario.
export const watchRoom = (userId: string) => `presence:watch:${userId}`;
