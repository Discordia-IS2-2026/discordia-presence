export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

//Estado de actividad visible para OTROS usuarios.
//CA1 implementa online/offline; CA2 agregara "idle" (ausente) y CA3
//"dnd"/"invisible" (eleccion manual), sin cambiar el protocolo.
export type PresenceStatus = "online" | "offline";

//Regla de CA1: un usuario esta "en linea" mientras tenga al menos una
//conexion activa (web y/o mobile). Multi-dispositivo: el conteo lo lleva
//el store; aca solo se traduce a estado.
export function statusFor(connections: number): PresenceStatus {
  return connections > 0 ? "online" : "offline";
}

//Room de Socket.IO con los suscriptores que miran la presencia de un usuario.
export const watchRoom = (userId: string) => `presence:watch:${userId}`;
