import { HttpSpotifyClient, SpotifyApiError, toActivity, toSpotifyTrack } from "../src/spotify";

describe("toSpotifyTrack", () => {
  it("traduce una cancion al contrato de actividad", () => {
    const track = toSpotifyTrack({
      is_playing: true,
      currently_playing_type: "track",
      item: {
        type: "track",
        name: "Canción",
        artists: [{ name: "Artista" }, { name: "Invitado" }],
        album: {
          name: "Álbum",
          images: [{ url: "https://i.scdn.co/image/grande" }, { url: "https://i.scdn.co/image/chica" }],
        },
        external_urls: { spotify: "https://open.spotify.com/track/abc" },
      },
    });

    expect(track).toEqual({
      title: "Canción",
      artist: "Artista, Invitado",
      album: "Álbum",
      albumArtUrl: "https://i.scdn.co/image/grande",
      trackUrl: "https://open.spotify.com/track/abc",
      isPlaying: true,
    });
  });

  it("traduce un episodio usando el nombre del podcast", () => {
    const track = toSpotifyTrack({
      is_playing: false,
      currently_playing_type: "episode",
      item: {
        type: "episode",
        name: "Episodio",
        show: { name: "Podcast", images: [{ url: "https://i.scdn.co/image/show" }] },
        external_urls: { spotify: "https://open.spotify.com/episode/abc" },
      },
    });

    expect(track).toMatchObject({
      title: "Episodio",
      artist: "Podcast",
      album: null,
      albumArtUrl: "https://i.scdn.co/image/show",
      isPlaying: false,
    });
  });

  it("ignora anuncios, respuestas vacias e items sin titulo", () => {
    expect(toSpotifyTrack({ currently_playing_type: "ad", item: { name: "Ad" } })).toBeNull();
    expect(toSpotifyTrack(null)).toBeNull();
    expect(toSpotifyTrack({ item: null })).toBeNull();
    expect(toSpotifyTrack({ item: { type: "track" } })).toBeNull();
  });
});

describe("toActivity", () => {
  it("agrega kind y updatedAt", () => {
    const activity = toActivity(
      { title: "T", artist: null, album: null, albumArtUrl: null, trackUrl: null, isPlaying: true },
      new Date("2026-11-20T12:00:00.000Z"),
    );
    expect(activity).toEqual({
      kind: "spotify",
      title: "T",
      artist: null,
      album: null,
      albumArtUrl: null,
      trackUrl: null,
      isPlaying: true,
      updatedAt: "2026-11-20T12:00:00.000Z",
    });
  });
});

describe("HttpSpotifyClient", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  function mockFetch(response: Partial<Response>) {
    global.fetch = jest.fn().mockResolvedValue(response) as unknown as typeof fetch;
  }

  it("204 significa que no hay nada sonando", async () => {
    mockFetch({ status: 204, ok: true });
    await expect(new HttpSpotifyClient("https://api.test").fetchCurrentlyPlaying("t")).resolves.toBeNull();
  });

  it("401 y 429 se distinguen para que el poller reaccione", async () => {
    mockFetch({ status: 401, ok: false });
    await expect(new HttpSpotifyClient("https://api.test").fetchCurrentlyPlaying("t")).rejects.toMatchObject({
      statusCode: 401,
    });

    mockFetch({ status: 429, ok: false, headers: new Headers({ "retry-after": "12" }) });
    await expect(new HttpSpotifyClient("https://api.test").fetchCurrentlyPlaying("t")).rejects.toMatchObject({
      statusCode: 429,
      retryAfterSeconds: 12,
    });
  });

  it("manda el access token y parsea el cuerpo", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: async () => ({ is_playing: true, item: { type: "track", name: "T", artists: [{ name: "A" }] } }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const track = await new HttpSpotifyClient("https://api.test").fetchCurrentlyPlaying("token");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.test/v1/me/player/currently-playing",
      expect.objectContaining({ headers: { Authorization: "Bearer token" } }),
    );
    expect(track?.title).toBe("T");
  });

  it("clasifica un fallo de red como statusCode 0", async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
    await expect(new HttpSpotifyClient("https://api.test").fetchCurrentlyPlaying("t")).rejects.toBeInstanceOf(
      SpotifyApiError,
    );
  });
});
