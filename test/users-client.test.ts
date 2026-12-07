import { HttpUsersClient } from "../src/users-client";

describe("HttpUsersClient", () => {
  afterEach(() => jest.restoreAllMocks());

  it("consulta tokens con autenticación interna y traduce el contrato de Users", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({
      tokens: [
        { user_id: "alice", access_token: "spotify-token", status: "active", show_activity: true },
        { user_id: "bob", access_token: null, status: "missing", show_activity: false },
      ],
    }));

    await expect(new HttpUsersClient("http://users.test", "internal-token")
      .fetchSpotifyTokens(["alice", "bob"])).resolves.toEqual([
      { userId: "alice", accessToken: "spotify-token", status: "active", showActivity: true },
      { userId: "bob", accessToken: null, status: "missing", showActivity: false },
    ]);
    expect(fetchMock).toHaveBeenCalledWith("http://users.test/internal/spotify/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": "internal-token" },
      body: JSON.stringify({ user_ids: ["alice", "bob"] }),
      signal: expect.any(AbortSignal),
    });
  });

  it("admite una respuesta sin tokens y omite la autenticación interna si no está configurada", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({}));

    await expect(new HttpUsersClient("http://users.test", "")
      .fetchSpotifyTokens([])).resolves.toEqual([]);
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ "Content-Type": "application/json" });
  });

  it("solicita un token renovado para el usuario", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({
      user_id: "alice", access_token: "renewed-token", status: "active", show_activity: true,
    }));

    await expect(new HttpUsersClient("http://users.test").refreshSpotifyToken("alice"))
      .resolves.toEqual({ userId: "alice", accessToken: "renewed-token", status: "active", showActivity: true });
    expect(fetchMock).toHaveBeenCalledWith("http://users.test/internal/spotify/refresh",
      expect.objectContaining({ body: JSON.stringify({ user_id: "alice" }) }));
  });

  it("reporta el estado de Spotify y acepta una respuesta 204 sin cuerpo", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    await expect(new HttpUsersClient("http://users.test")
      .reportSpotifyStatus("alice", "needs_reauth", "unauthorized")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("http://users.test/internal/spotify/status",
      expect.objectContaining({
        body: JSON.stringify({ user_id: "alice", status: "needs_reauth", error: "unauthorized" }),
      }));
  });

  it.each([401, 503])("conserva el código HTTP %i para manejar fallas de Users", async (status) => {
    jest.spyOn(global, "fetch").mockResolvedValue(new Response(null, { status }));

    await expect(new HttpUsersClient("http://users.test").fetchSpotifyTokens(["alice"]))
      .rejects.toMatchObject({ name: "UsersServiceError", statusCode: status });
  });

  it("distingue una falla de red de un rechazo HTTP", async () => {
    jest.spyOn(global, "fetch").mockRejectedValue(new Error("offline"));

    await expect(new HttpUsersClient("http://users.test").fetchSpotifyTokens(["alice"]))
      .rejects.toMatchObject({ name: "UsersServiceError", statusCode: 0 });
  });
});
