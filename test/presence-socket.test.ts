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
//Reloj controlable: el umbral de inactividad de los tests es de 1000 ms.
let clock = 0;
const IDLE_MS = 1000;

beforeEach(async () => {
  clock = 0;
  store = new InMemoryPresenceStore();
  presence = new PresenceSocket(store, { now: () => clock, idleTimeoutMs: IDLE_MS });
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

const activity = (c: Socket) => c.emit("presence:activity");
const setStatus = (c: Socket, status: unknown) => new Promise<unknown>((res) => c.emit("presence:set-status", { status }, res));
const waitForChange = (c: Socket) => new Promise<Record<string, unknown>>((res) => c.once("presence:changed", res));

const TRACK = {
  kind: "spotify" as const,
  title: "Canción",
  artist: "Artista",
  album: "Álbum",
  albumArtUrl: "https://i.scdn.co/image/abc",
  trackUrl: "https://open.spotify.com/track/abc",
  isPlaying: true,
  updatedAt: "2026-11-20T00:00:00.000Z",
};

describe("CA2: ausente automatico por inactividad", () => {
  it("tras el umbral sin actividad, el sweeper pasa al usuario a ausente y lo propaga", async () => {
    const alice = client();
    await connected(alice);
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await subscribe(alice, [BOB]);
    await settle();

    clock = IDLE_MS + 1;
    const idle = waitForChange(alice);
    await presence.sweepIdle();

    expect(await idle).toMatchObject({ userId: BOB, status: "idle" });
  });

  it("la actividad dentro del umbral mantiene al usuario en linea", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);
    clock = IDLE_MS - 100;
    activity(bob);
    await settle();

    clock = IDLE_MS + 50; // desde el ultimo heartbeat todavia no supero el umbral
    await presence.sweepIdle();

    expect(((await subscribe(alice, [BOB])) as SubscribeAck).users[BOB]).toBe("online");
  });

  it("un heartbeat tras la inactividad devuelve al usuario a en linea", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    clock = IDLE_MS + 1;
    await presence.sweepIdle();
    await settle();

    const back = waitForChange(alice);
    activity(bob);

    expect(await back).toMatchObject({ userId: BOB, status: "online" });
  });

  it("el snapshot de un usuario inactivo ya viene como ausente", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    clock = IDLE_MS + 1;
    await presence.sweepIdle();
    const alice = client();
    await connected(alice);

    expect(((await subscribe(alice, [BOB])) as SubscribeAck).users[BOB]).toBe("idle");
  });

  it("la actividad de cualquiera de sus dispositivos cuenta para el usuario", async () => {
    const web = client({ token: token(BOB) });
    const mobile = client({ token: token(BOB) });
    await connected(web);
    await connected(mobile);
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    clock = IDLE_MS - 100;
    activity(mobile);
    await settle();

    clock = IDLE_MS + 50;
    await presence.sweepIdle();

    expect(((await subscribe(alice, [BOB])) as SubscribeAck).users[BOB]).toBe("online");
  });

  it("no repite deltas mientras el estado no cambia", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const got = jest.fn();
    alice.on("presence:changed", got);

    clock = IDLE_MS + 1;
    await presence.sweepIdle();
    await presence.sweepIdle();
    await settle();

    expect(got).toHaveBeenCalledTimes(1);
  });
});

describe("CA3: estado manual (no molestar / invisible)", () => {
  it("dnd se propaga y la inactividad no lo sobrescribe", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);

    const dnd = waitForChange(alice);
    expect(await setStatus(bob, "dnd")).toEqual({ status: "dnd" });
    expect(await dnd).toMatchObject({ userId: BOB, status: "dnd" });

    clock = IDLE_MS + 1;
    await presence.sweepIdle();

    expect(((await subscribe(alice, [BOB])) as SubscribeAck).users[BOB]).toBe("dnd");
  });

  it("invisible se muestra como desconectado a los demas, pero sigue conectado", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);

    const offline = waitForChange(alice);
    await setStatus(bob, "invisible");

    expect(await offline).toMatchObject({ userId: BOB, status: "offline" });
    clock = IDLE_MS + 1;
    await presence.sweepIdle();
    expect(((await subscribe(alice, [BOB])) as SubscribeAck).users[BOB]).toBe("offline");
  });

  it("auto vuelve al estado automatico", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    await setStatus(bob, "dnd");

    const online = waitForChange(alice);
    await setStatus(bob, "auto");

    expect(await online).toMatchObject({ userId: BOB, status: "online" });
  });

  it("la elección manual se limpia al cerrar todas las conexiones (vuelve a automatico al reconectar)", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await setStatus(bob, "dnd");
    bob.close();
    await settle();

    const bob2 = client({ token: token(BOB) });
    await connected(bob2);
    const alice = client();
    await connected(alice);

    expect(((await subscribe(alice, [BOB])) as SubscribeAck).users[BOB]).toBe("online");
  });

  it("rechaza un estado manual inválido", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    expect(await setStatus(bob, "idle")).toEqual({ error: "status inválido" });
    expect(await setStatus(bob, undefined)).toEqual({ error: "status inválido" });
  });
});

describe("Actividad de Spotify", () => {
  const nextActivity = (c: Socket) =>
    new Promise<Record<string, unknown>>((res) => c.once("presence:activity-changed", res));

  async function withActivity(userId: string, value: typeof TRACK | null) {
    await store.writeActivity(userId, value);
    await presence.publishActivity(userId, value);
  }

  it("el snapshot incluye la actividad de un usuario visible", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await withActivity(BOB, TRACK);

    const alice = client();
    await connected(alice);
    const ack = (await subscribe(alice, [BOB])) as SubscribeAck;

    expect(ack.activities).toEqual({ [BOB]: TRACK });
  });

  it("quien esta suscripto recibe presence:activity-changed al empezar a escuchar", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await settle();

    const changed = nextActivity(alice);
    await withActivity(BOB, TRACK);

    expect(await changed).toMatchObject({ userId: BOB, activity: TRACK });
  });

  it("no repite el delta si la misma cancion se vuelve a publicar", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await withActivity(BOB, TRACK);
    await settle();

    const got = jest.fn();
    alice.on("presence:activity-changed", got);
    await withActivity(BOB, { ...TRACK, updatedAt: "2026-11-20T00:00:30.000Z" });
    await settle();

    expect(got).not.toHaveBeenCalled();
  });

  it("al dejar de escuchar emite activity null", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await withActivity(BOB, TRACK);
    await settle();

    const stopped = nextActivity(alice);
    await withActivity(BOB, null);

    expect(await stopped).toMatchObject({ userId: BOB, activity: null });
  });

  it("invisible oculta la actividad y volver a online la muestra de nuevo", async () => {
    const alice = client();
    await connected(alice);
    await subscribe(alice, [BOB]);
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await withActivity(BOB, TRACK);
    await settle();

    const hidden = nextActivity(alice);
    await setStatus(bob, "invisible");
    expect(await hidden).toMatchObject({ userId: BOB, activity: null });

    const shown = nextActivity(alice);
    await setStatus(bob, "auto");
    expect(await shown).toMatchObject({ userId: BOB, activity: TRACK });
  });

  it("el snapshot no incluye actividad de un usuario invisible u offline", async () => {
    const bob = client({ token: token(BOB) });
    await connected(bob);
    await setStatus(bob, "invisible");
    await store.writeActivity(BOB, TRACK);

    const alice = client();
    await connected(alice);
    const ack = (await subscribe(alice, [BOB, CAROL])) as SubscribeAck;

    expect(ack.activities).toEqual({});
  });
});
