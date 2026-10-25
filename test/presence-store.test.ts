import { InMemoryPresenceStore } from "../src/presence-store";

describe("InMemoryPresenceStore (conteo de conexiones)", () => {
  it("cuenta conexiones por usuario", async () => {
    const store = new InMemoryPresenceStore();
    expect(await store.connect("u1")).toBe(1);
    expect(await store.connect("u1")).toBe(2);
    expect(await store.getConnections(["u1"])).toEqual({ u1: 2 });
  });

  it("disconnect descuenta y nunca baja de cero", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    expect(await store.disconnect("u1")).toBe(0);
    expect(await store.disconnect("u1")).toBe(0);
    expect(await store.getConnections(["u1"])).toEqual({ u1: 0 });
  });

  it("getConnections devuelve 0 para usuarios sin conexiones", async () => {
    const store = new InMemoryPresenceStore();
    expect(await store.getConnections(["nadie"])).toEqual({ nadie: 0 });
    expect(await store.getConnections([])).toEqual({});
  });

  it("ping y close no fallan", async () => {
    const store = new InMemoryPresenceStore();
    await expect(store.ping()).resolves.toBeUndefined();
    await expect(store.close()).resolves.toBeUndefined();
  });
});
