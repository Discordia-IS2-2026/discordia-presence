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

  //El adapter publica sin esperar ni capturar la respuesta: si Redis cae, la promesa
  //se rechaza sin nadie que la maneje y Node cierra el proceso. Se loguea en su lugar.
  const publish = pub.publish.bind(pub);
  pub.publish = ((...args: Parameters<typeof publish>) =>
    publish(...args).catch((err: unknown) => {
      log.error({ err }, "no se pudo publicar el delta entre instancias");
      return 0;
    })) as unknown as typeof pub.publish;
  return {
    pub,
    sub,
    close: async () => {
      await Promise.allSettled([pub.quit(), sub.quit()]);
    },
  };
}
