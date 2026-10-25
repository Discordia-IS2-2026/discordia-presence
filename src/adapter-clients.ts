import { createClient, RedisClientType } from "redis";
import { config } from "./config";
import { loggerFor } from "./logger";

const log = loggerFor("redis-adapter");

export interface AdapterClients {
  pub: RedisClientType;
  sub: RedisClientType;
  close(): Promise<void>;
}

//Pub/sub dedicado para el redis-adapter de Socket.IO: un cliente en modo
//subscribe no puede ejecutar otros comandos, por eso se duplica.
export async function createAdapterClients(url = config.redisUrl): Promise<AdapterClients> {
  const pub = createClient({ url }) as RedisClientType;
  pub.on("error", (err: Error) => log.error({ err }, "Redis pub client error"));
  const sub = pub.duplicate() as RedisClientType;
  sub.on("error", (err: Error) => log.error({ err }, "Redis sub client error"));
  await Promise.all([pub.connect(), sub.connect()]);
  return {
    pub,
    sub,
    close: async () => {
      await Promise.allSettled([pub.quit(), sub.quit()]);
    },
  };
}
