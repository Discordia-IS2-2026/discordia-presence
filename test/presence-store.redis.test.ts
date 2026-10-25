import http from "http";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { createAdapter } from "@socket.io/redis-adapter";
import { io as connectClient, Socket } from "socket.io-client";
import { createAdapterClients, AdapterClients } from "../src/adapter-clients";
import { createApp } from "../src/app";
import { PresenceSocket, SOCKET_PATH } from "../src/presence-socket";
import { RedisPresenceStore } from "../src/presence-store";

// Integracion real contra Redis (valida los scripts Lua). Se corre solo si se
// define PRESENCE_TEST_REDIS_URL, p. ej. redis://localhost:16379.
const url = process.env.PRESENCE_TEST_REDIS_URL;
const describeRedis = url ? describe : describe.skip;

describeRedis("RedisPresenceStore (contra Redis real)", () => {
  let store: RedisPresenceStore;
  const user = `00000000-0000-4000-8000-${Date.now().toString().padStart(12, "0").slice(-12)}`;

  beforeAll(() => {
    store = new RedisPresenceStore(url);
  });

  afterAll(async () => {
    await store.close();
  });

  it("cuenta conexiones y clampa en cero", async () => {
    expect(await store.getConnections([user])).toEqual({ [user]: 0 });
    expect(await store.connect(user)).toBe(1);
    expect(await store.connect(user)).toBe(2);
    expect(await store.getConnections([user])).toEqual({ [user]: 2 });
    expect(await store.disconnect(user)).toBe(1);
    expect(await store.disconnect(user)).toBe(0);
    expect(await store.disconnect(user)).toBe(0);
    expect(await store.getConnections([user])).toEqual({ [user]: 0 });
  });

  it("ping responde", async () => {
    await expect(store.ping()).resolves.toBeUndefined();
  });
});

describeRedis("CA1 multi-instancia (dos servidores con redis-adapter)", () => {
  const token = (sub: string) => jwt.sign({ sub, rol: "user", type: "access" }, "test-secret");
  const WATCHER = "00000000-0000-4000-8000-0000000000bb";
  const WATCHED_USER = "00000000-0000-4000-8000-0000000000cc";
  const servers: http.Server[] = [];
  const sockets: PresenceSocket[] = [];
  const adapters: AdapterClients[] = [];
  const stores: RedisPresenceStore[] = [];
  const clients: Socket[] = [];
  let urlA: string;
  let urlB: string;

  async function instance(): Promise<string> {
    const store = new RedisPresenceStore(url);
    stores.push(store);
    const presence = new PresenceSocket(store);
    const adapter = await createAdapterClients(url);
    adapters.push(adapter);
    const server = http.createServer(createApp());
    await presence.attach(server, createAdapter(adapter.pub, adapter.sub));
    await new Promise<void>((r) => server.listen(0, r));
    servers.push(server);
    sockets.push(presence);
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  function connect(base: string, sub: string): Promise<Socket> {
    const c = connectClient(base, {
      path: SOCKET_PATH,
      transports: ["websocket"],
      auth: { token: token(sub) },
      reconnection: false,
      forceNew: true,
    });
    clients.push(c);
    return new Promise((res, rej) => {
      c.once("connect", () => res(c));
      c.once("connect_error", rej);
    });
  }

  beforeAll(async () => {
    urlA = await instance();
    urlB = await instance();
  });

  afterAll(async () => {
    clients.forEach((c) => c.close());
    for (const p of sockets) await p.close();
    for (const s of servers) s.close();
    for (const a of adapters) await a.close();
    for (const s of stores) await s.close();
  });

  it("un delta online originado en la instancia B llega al suscriptor de la instancia A", async () => {
    const watcher = await connect(urlA, WATCHER);
    const ack = await new Promise<{ users: Record<string, string> }>((res) =>
      watcher.emit("presence:subscribe", { userIds: [WATCHED_USER] }, res),
    );
    expect(ack.users[WATCHED_USER]).toBe("offline");

    const online = new Promise<Record<string, unknown>>((res) => watcher.once("presence:changed", res));
    await connect(urlB, WATCHED_USER);

    expect(await online).toMatchObject({ userId: WATCHED_USER, status: "online" });
  });
});
