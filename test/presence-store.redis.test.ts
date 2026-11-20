import http from "http";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { createAdapter } from "@socket.io/redis-adapter";
import { io as connectClient, Socket } from "socket.io-client";
import { AdapterClients, createAdapterClients } from "../src/adapter-clients";
import { createApp } from "../src/app";
import { PresenceSocket, SOCKET_PATH } from "../src/presence-socket";
import { RedisPresenceStore } from "../src/presence-store";

// Integracion real contra Redis (valida los scripts Lua). Se corre solo si se
// define PRESENCE_TEST_REDIS_URL, p. ej. redis://localhost:16379.
const url = process.env.PRESENCE_TEST_REDIS_URL;
const describeRedis = url ? describe : describe.skip;

const uid = (n: number) => `00000000-0000-4000-8000-${Date.now().toString().slice(-6)}${String(n).padStart(6, "0")}`;

describeRedis("RedisPresenceStore (contra Redis real)", () => {
  let store: RedisPresenceStore;

  beforeAll(() => {
    store = new RedisPresenceStore(url);
  });

  afterAll(async () => {
    await store.close();
  });

  it("cuenta conexiones, clampa en cero y mantiene el conjunto de activos", async () => {
    const user = uid(1);
    expect((await store.readStates([user]))[user].connections).toBe(0);
    expect(await store.connect(user)).toBe(1);
    expect(await store.connect(user)).toBe(2);
    expect(await store.listActive()).toContain(user);
    expect(await store.disconnect(user)).toBe(1);
    expect(await store.disconnect(user)).toBe(0);
    expect(await store.disconnect(user)).toBe(0);
    expect((await store.readStates([user]))[user].connections).toBe(0);
    expect(await store.listActive()).not.toContain(user);
  });

  it("CA2: marca inactivo una sola vez y touch lo devuelve a activo", async () => {
    const user = uid(2);
    await store.connect(user);
    await store.touch(user, 1000);

    expect(await store.markIdleIfInactive(user, 500)).toBe(false);
    expect(await store.markIdleIfInactive(user, 2000)).toBe(true);
    expect(await store.markIdleIfInactive(user, 2000)).toBe(false);
    expect((await store.readStates([user]))[user].idle).toBe(true);

    await store.touch(user, 3000);
    expect((await store.readStates([user]))[user].idle).toBe(false);
    await store.disconnect(user);
  });

  it("CA3: la elección manual se limpia al cerrar la última conexión", async () => {
    const user = uid(3);
    await store.connect(user);
    await store.setManual(user, "dnd");
    expect((await store.readStates([user]))[user].manual).toBe("dnd");
    await store.disconnect(user);
    expect((await store.readStates([user]))[user].manual).toBeNull();
  });

  it("swapPublished devuelve el valor anterior de forma atomica", async () => {
    const user = uid(4);
    expect(await store.swapPublished(user, "online")).toBeNull();
    expect(await store.swapPublished(user, "idle")).toBe("online");
    expect(await store.swapPublished(user, "idle")).toBe("idle");
  });

  it("guarda y borra la actividad de Spotify por usuario", async () => {
    const user = uid(5);
    const activity = {
      kind: "spotify" as const,
      title: "Cancion",
      artist: "Artista",
      album: "Album",
      albumArtUrl: null,
      trackUrl: null,
      isPlaying: true,
      updatedAt: "2026-11-20T00:00:00.000Z",
    };

    expect(await store.readActivity(user)).toBeNull();
    await store.writeActivity(user, activity);
    expect(await store.readActivity(user)).toEqual(activity);
    expect(await store.readActivities([user])).toEqual({ [user]: activity });

    await store.writeActivity(user, null);
    expect(await store.readActivity(user)).toBeNull();
  });

  it("swapPublishedActivity deduplica la firma y admite null", async () => {
    const user = uid(6);
    expect(await store.swapPublishedActivity(user, "firma")).toBeNull();
    expect(await store.swapPublishedActivity(user, "firma")).toBe("firma");
    expect(await store.swapPublishedActivity(user, null)).toBe("firma");
    expect(await store.swapPublishedActivity(user, null)).toBeNull();
  });

  it("el lock de sondeo es exclusivo y respeta al duenio", async () => {
    expect(await store.acquirePollLock("spotify-test", "a", 60000)).toBe(true);
    expect(await store.acquirePollLock("spotify-test", "b", 60000)).toBe(false);
    await store.releasePollLock("spotify-test", "b");
    expect(await store.acquirePollLock("spotify-test", "b", 60000)).toBe(false);
    await store.releasePollLock("spotify-test", "a");
    expect(await store.acquirePollLock("spotify-test", "b", 60000)).toBe(true);
    await store.releasePollLock("spotify-test", "b");
  });

  it("ping responde", async () => {
    await expect(store.ping()).resolves.toBeUndefined();
  });
});

describeRedis("CA1/CA2/CA3 multi-instancia (dos servidores con redis-adapter)", () => {
  const token = (sub: string) => jwt.sign({ sub, rol: "user", type: "access" }, "test-secret");
  const WATCHER = uid(10);
  const WATCHED_USER = uid(11);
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

  it("CA1: un delta online originado en la instancia B llega al suscriptor de la instancia A", async () => {
    const watcher = await connect(urlA, WATCHER);
    const ack = await new Promise<{ users: Record<string, string> }>((res) =>
      watcher.emit("presence:subscribe", { userIds: [WATCHED_USER] }, res),
    );
    expect(ack.users[WATCHED_USER]).toBe("offline");

    const online = new Promise<Record<string, unknown>>((res) => watcher.once("presence:changed", res));
    await connect(urlB, WATCHED_USER);

    expect(await online).toMatchObject({ userId: WATCHED_USER, status: "online" });
  });

  it("CA3: el set-status dnd de la instancia B llega a la instancia A", async () => {
    const watcher = await connect(urlA, WATCHER);
    const bob = await connect(urlB, WATCHED_USER);
    await new Promise<void>((res) => watcher.emit("presence:subscribe", { userIds: [WATCHED_USER] }, () => res()));

    const dnd = new Promise<Record<string, unknown>>((res) => watcher.once("presence:changed", res));
    await new Promise((res) => bob.emit("presence:set-status", { status: "dnd" }, res));

    expect(await dnd).toMatchObject({ userId: WATCHED_USER, status: "dnd" });
  });
});
