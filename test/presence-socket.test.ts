import http from "http";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { io as connectClient, Socket } from "socket.io-client";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { InMemoryPresenceStore } from "../src/presence-store";
import { PresenceSocket, SOCKET_PATH, SubscribeAck } from "../src/presence-socket";

const token = (sub: string, type = "access") => jwt.sign({ sub, rol: "user", type }, "test-secret");

const ALICE = "00000000-0000-4000-8000-000000000001";
const BOB = "00000000-0000-4000-8000-000000000002";
const CAROL = "00000000-0000-4000-8000-000000000003";

let server: http.Server;
let url: string;
let store: InMemoryPresenceStore;
let presence: PresenceSocket;
const clients: Socket[] = [];

beforeEach(async () => {
  store = new InMemoryPresenceStore();
  presence = new PresenceSocket(store);
  server = http.createServer(createApp());
  await presence.attach(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await presence.close();
  server.close();
});

function client(auth: Record<string, unknown> = { token: token(ALICE) }, extra: Record<string, unknown> = {}) {
  const c = connectClient(url, { path: SOCKET_PATH, transports: ["websocket"], auth, reconnection: false, forceNew: true, ...extra });
  clients.push(c);
  return c;
}
const connected = (c: Socket) => new Promise<void>((res, rej) => (c.once("connect", () => res()), c.once("connect_error", (e) => rej(e))));
const subscribe = (c: Socket, userIds: unknown) =>
  new Promise<SubscribeAck | { error: string }>((res) => c.emit("presence:subscribe", { userIds }, res));
const nextChange = (c: Socket) => new Promise<Record<string, unknown>>((res) => c.once("presence:changed", res));
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("autenticacion del socket", () => {
  it("rechaza sin token", async () => {
    await expect(connected(client({}))).rejects.toThrow("unauthorized");
  });
  it("rechaza un refresh token", async () => {
    await expect(connected(client({ token: token(ALICE, "refresh") }))).rejects.toThrow("unauthorized");
  });
  it("rechaza un token invalido", async () => {
    await expect(connected(client({ token: "basura" }))).rejects.toThrow("unauthorized");
  });
  it("acepta un access token valido", async () => {
    await expect(connected(client())).resolves.toBeUndefined();
  });
  it("con INTERNAL_SERVICE_TOKEN exige el header x-internal-token", async () => {
    config.internalServiceToken = "s3cret";
    try {
      await expect(connected(client())).rejects.toThrow("unauthorized");
      await expect(connected(client({ token: token(ALICE) }, { extraHeaders: { "x-internal-token": "s3cret" } }))).resolves.toBeUndefined();
    } finally {
      config.internalServiceToken = undefined;
    }
  });
});

describe("CA1: estado en linea al estar conectado", () => {
  it("un usuario conectado aparece en linea en el snapshot de quien lo mira", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);

    const ack = (await subscribe(alice, [BOB])) as SubscribeAck;

    expect(ack.users).toEqual({ [BOB]: "online" });
  });

  it("un usuario sin conexiones aparece desconectado (offline) en el snapshot", async () => {
    const alice = client();
    await connected(alice);

    const ack = (await subscribe(alice, [CAROL])) as SubscribeAck;

    expect(ack.users).toEqual({ [CAROL]: "offline" });
  });

  it("quien esta suscripto recibe presence:changed online cuando el usuario se conecta", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);

    const changed = nextChange(alice);
    const bob = client({ token: token(BOB) });
    await connected(bob);

    expect(await changed).toMatchObject({ userId: BOB, status: "online" });
  });

  it("multi-dispositivo: el segundo socket del mismo usuario no repite el delta online", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const got = jest.fn();
    alice.on("presence:changed", got);

    const webTab = client({ token: token(BOB) });
    await connected(webTab);
    const mobile = client({ token: token(BOB) });
    await connected(mobile);
    await settle();

    expect(got).toHaveBeenCalledTimes(1);
    expect(got).toHaveBeenCalledWith(expect.objectContaining({ userId: BOB, status: "online" }));
  });

  it("no recibe deltas de usuarios a los que no se suscribio", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [CAROL]);
    const got = jest.fn();
    alice.on("presence:changed", got);

    const bob = client({ token: token(BOB) });
    await connected(bob);
    await settle();

    expect(got).not.toHaveBeenCalled();
  });

  it("despues de presence:unsubscribe deja de recibir deltas", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    await new Promise<void>((r) => alice.emit("presence:unsubscribe", { userIds: [BOB] }, r));
    const got = jest.fn();
    alice.on("presence:changed", got);

    const bob = client({ token: token(BOB) });
    await connected(bob);
    await settle();

    expect(got).not.toHaveBeenCalled();
  });
});

describe("CA4: desconexion", () => {
  it("cuando el usuario cierra su ultima conexion, quien lo mira recibe presence:changed offline", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await settle();

    const changed = nextChange(alice);
    bob.close();

    expect(await changed).toMatchObject({ userId: BOB, status: "offline" });
  });

  it("con dos dispositivos, cerrar uno no lo pone offline; cerrar el ultimo sí", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const got = jest.fn();
    alice.on("presence:changed", got);

    const webTab = client({ token: token(BOB) });
    const mobile = client({ token: token(BOB) });
    await connected(webTab);
    await connected(mobile);
    await settle();
    got.mockClear();

    webTab.close();
    await settle();
    expect(got).not.toHaveBeenCalled();

    mobile.close();
    await settle();
    expect(got).toHaveBeenCalledTimes(1);
    expect(got).toHaveBeenCalledWith(expect.objectContaining({ userId: BOB, status: "offline" }));
  });
});

describe("presence:subscribe: validacion", () => {
  it("valida el payload: no-UUID, no-array, vacio y demasiados ids", async () => {
    const c = client();
    await connected(c);
    expect(await subscribe(c, ["no-uuid"])).toEqual({ error: "userIds inválido" });
    expect(await subscribe(c, "x")).toEqual({ error: "userIds inválido" });
    expect(await subscribe(c, [])).toEqual({ error: "userIds inválido" });
    const many = Array.from({ length: config.presence.maxSubscribeIds + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(await subscribe(c, many)).toEqual({ error: "userIds inválido" });
  });

  it("deduplica ids repetidos en la misma suscripcion", async () => {
    const c = client();
    await connected(c);
    const ack = (await subscribe(c, [BOB, BOB])) as SubscribeAck;
    expect(Object.keys(ack.users)).toEqual([BOB]);
  });
});
