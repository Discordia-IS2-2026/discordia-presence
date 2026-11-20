import { InMemoryPresenceStore } from "../src/presence-store";
import { SpotifyActivityPoller } from "../src/spotify-poller";
import { SpotifyApiError, SpotifyClient, SpotifyTrack } from "../src/spotify";
import { SpotifyToken, UsersClient } from "../src/users-client";
import { UserActivity } from "../src/domain";

const ALICE = "00000000-0000-4000-8000-000000000001";
const BOB = "00000000-0000-4000-8000-000000000002";

const TRACK: SpotifyTrack = {
  title: "Canción",
  artist: "Artista",
  album: "Álbum",
  albumArtUrl: "https://i.scdn.co/image/abc",
  trackUrl: "https://open.spotify.com/track/abc",
  isPlaying: true,
};

function token(overrides: Partial<SpotifyToken> = {}): SpotifyToken {
  return {
    userId: ALICE,
    accessToken: "access",
    status: "active",
    showActivity: true,
    ...overrides,
  };
}

class FakeUsers implements UsersClient {
  tokens: SpotifyToken[] = [];
  refreshed: SpotifyToken | null = null;
  reported: { userId: string; status: string; error: string | null }[] = [];
  fetchCalls: string[][] = [];
  refreshCalls: string[] = [];

  async fetchSpotifyTokens(userIds: string[]) {
    this.fetchCalls.push(userIds);
    return this.tokens.filter((t) => userIds.includes(t.userId));
  }

  async refreshSpotifyToken(userId: string) {
    this.refreshCalls.push(userId);
    return this.refreshed ?? token({ userId, accessToken: null, status: "needs_reauth" });
  }

  async reportSpotifyStatus(userId: string, status: "active" | "needs_reauth" | "error", error: string | null) {
    this.reported.push({ userId, status, error });
  }
}

class FakeSpotify implements SpotifyClient {
  track: SpotifyTrack | null = TRACK;
  errors = new Map<string, SpotifyApiError>();
  calls: string[] = [];

  async fetchCurrentlyPlaying(accessToken: string) {
    this.calls.push(accessToken);
    const error = this.errors.get(accessToken);
    if (error) throw error;
    return this.track;
  }
}

function setup() {
  const store = new InMemoryPresenceStore();
  const users = new FakeUsers();
  const spotify = new FakeSpotify();
  const published: { userId: string; activity: UserActivity | null }[] = [];
  const poller = new SpotifyActivityPoller({
    store,
    users,
    spotify,
    onActivity: (userId, activity) => {
      published.push({ userId, activity });
    },
    now: () => new Date("2026-11-20T00:00:00.000Z"),
  });
  return { store, users, spotify, published, poller };
}

describe("SpotifyActivityPoller", () => {
  it("consulta solo a los usuarios conectados y visibles con conexion activa", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    await store.connect(BOB);
    await store.setManual(BOB, "invisible");
    users.tokens = [token(), token({ userId: BOB })];

    await poller.pollOnce();

    expect(users.fetchCalls).toEqual([[ALICE]]);
    expect(spotify.calls).toEqual(["access"]);
    expect(published).toEqual([
      expect.objectContaining({
        userId: ALICE,
        activity: expect.objectContaining({ title: "Canción", kind: "spotify" }),
      }),
    ]);
    expect((await store.readActivity(ALICE))?.title).toBe("Canción");
  });

  it("sin nadie conectado no llama a discordia-users ni a Spotify", async () => {
    const { users, spotify, poller } = setup();
    await poller.pollOnce();
    expect(users.fetchCalls).toEqual([]);
    expect(spotify.calls).toEqual([]);
  });

  it("show_activity=false borra la actividad y publica null", async () => {
    const { store, users, published, poller } = setup();
    await store.connect(ALICE);
    await store.writeActivity(ALICE, {
      kind: "spotify",
      ...TRACK,
      updatedAt: "2026-11-19T00:00:00.000Z",
    });
    users.tokens = [token({ showActivity: false })];

    await poller.pollOnce();

    expect(await store.readActivity(ALICE)).toBeNull();
    expect(published).toEqual([{ userId: ALICE, activity: null }]);
  });

  it("si no hay nada sonando borra la actividad", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    users.tokens = [token()];
    spotify.track = null;

    await poller.pollOnce();

    expect(published).toEqual([{ userId: ALICE, activity: null }]);
    expect(await store.readActivity(ALICE)).toBeNull();
  });

  it("si Spotify responde 401 pide un token nuevo y reintenta", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    users.tokens = [token({ accessToken: "viejo" })];
    users.refreshed = token({ accessToken: "nuevo" });
    spotify.errors.set("viejo", new SpotifyApiError("vencido", 401));

    await poller.pollOnce();

    expect(users.refreshCalls).toEqual([ALICE]);
    expect(spotify.calls).toEqual(["viejo", "nuevo"]);
    expect((await store.readActivity(ALICE))?.title).toBe("Canción");
    expect(published[0].activity).not.toBeNull();
  });

  it("si el token renovado sigue fallando marca needs_reauth y limpia", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    users.tokens = [token({ accessToken: "viejo" })];
    users.refreshed = token({ accessToken: "nuevo" });
    spotify.errors.set("viejo", new SpotifyApiError("vencido", 401));
    spotify.errors.set("nuevo", new SpotifyApiError("vencido", 401));

    await poller.pollOnce();

    expect(users.reported).toEqual([
      { userId: ALICE, status: "needs_reauth", error: "Spotify rechazó el token renovado." },
    ]);
    expect(await store.readActivity(ALICE)).toBeNull();
    expect(published).toEqual([{ userId: ALICE, activity: null }]);
  });

  it("un 403 marca la conexion con error y limpia la actividad", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    users.tokens = [token()];
    spotify.errors.set("access", new SpotifyApiError("prohibido", 403));

    await poller.pollOnce();

    expect(users.reported).toEqual([
      { userId: ALICE, status: "error", error: "Spotify rechazó la consulta (403)." },
    ]);
    expect(await store.readActivity(ALICE)).toBeNull();
    expect(published).toEqual([{ userId: ALICE, activity: null }]);
  });

  it("una falla temporal (429 o red) conserva la ultima actividad", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    const previous: UserActivity = {
      kind: "spotify",
      ...TRACK,
      updatedAt: "2026-11-19T00:00:00.000Z",
    };
    await store.writeActivity(ALICE, previous);
    users.tokens = [token()];
    spotify.errors.set("access", new SpotifyApiError("rate limited", 429, 30));

    await poller.pollOnce();

    expect(await store.readActivity(ALICE)).toEqual(previous);
    expect(published).toEqual([]);
  });

  it("una conexion needs_reauth o ausente no consulta Spotify y limpia", async () => {
    const { store, users, spotify, published, poller } = setup();
    await store.connect(ALICE);
    await store.connect(BOB);
    users.tokens = [token({ status: "needs_reauth" })];

    await poller.pollOnce();

    expect(spotify.calls).toEqual([]);
    expect(published).toEqual(
      expect.arrayContaining([
        { userId: ALICE, activity: null },
        { userId: BOB, activity: null },
      ]),
    );
  });

  it("solo una instancia sondea por vuelta (lock en Redis)", async () => {
    const { store, users, poller } = setup();
    await store.connect(ALICE);
    users.tokens = [token()];
    expect(await store.acquirePollLock("spotify", "otra-instancia", 60_000)).toBe(true);

    await poller.pollOnce();

    expect(users.fetchCalls).toEqual([]);
    await store.releasePollLock("spotify", "otra-instancia");
    await poller.pollOnce();
    expect(users.fetchCalls).toEqual([[ALICE]]);
  });
});
