import type { Server as HttpServer } from "http";
import { createAdapter } from "@socket.io/redis-adapter";
import { AdapterClients, createAdapterClients } from "./adapter-clients";
import { config } from "./config";
import { loggerFor } from "./logger";
import type { ReadinessCheck } from "./health";
import { PresenceSocket } from "./presence-socket";
import { RedisPresenceStore } from "./presence-store";
import { SpotifyActivityPoller } from "./spotify-poller";
import { HttpSpotifyClient } from "./spotify";
import { HttpUsersClient } from "./users-client";

const log = loggerFor("composition");

//Unico lugar donde se arman las dependencias reales. Los tests arman las suyas
//con fakes y llaman directo a PresenceSocket.
export function buildRuntime() {
  const store = new RedisPresenceStore();
  const presenceSocket = new PresenceSocket(store);
  const poller = config.spotify.activityEnabled
    ? new SpotifyActivityPoller({
        store,
        users: new HttpUsersClient(),
        spotify: new HttpSpotifyClient(),
        onActivity: (userId, activity) => presenceSocket.publishActivity(userId, activity),
      })
    : null;
  let adapterClients: AdapterClients | null = null;

  const readiness: ReadinessCheck[] = [{ name: "redis", check: () => store.ping() }];

  //El redis-adapter reparte los deltas entre instancias. Si no hay Redis para
  //el adapter, la instancia arranca igual y sirve solo a sus propios sockets.
  const attachSocket = async (server: HttpServer) => {
    try {
      adapterClients = await createAdapterClients();
      await presenceSocket.attach(server, createAdapter(adapterClients.pub, adapterClients.sub));
    } catch (err) {
      log.warn({ err }, "sin redis-adapter: la presencia funciona solo en esta instancia");
      await presenceSocket.attach(server);
    }
    presenceSocket.startIdleSweeper(config.presence.sweepIntervalMs);
    poller?.start();
  };

  return {
    readiness,
    attachSocket,
    close: async () => {
      await poller?.close();
      await presenceSocket.close();
      await adapterClients?.close();
      await store.close();
    },
  };
}
