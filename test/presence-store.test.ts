import { InMemoryPresenceStore } from "../src/presence-store";

describe("InMemoryPresenceStore", () => {
  it("cuenta conexiones por usuario y nunca baja de cero", async () => {
    const store = new InMemoryPresenceStore();
    expect(await store.connect("u1")).toBe(1);
    expect(await store.connect("u1")).toBe(2);
    expect(await store.disconnect("u1")).toBe(1);
    expect(await store.disconnect("u1")).toBe(0);
    expect(await store.disconnect("u1")).toBe(0);
    expect((await store.readStates(["u1"])).u1.connections).toBe(0);
  });

  it("mantiene el conjunto de usuarios activos", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    await store.connect("u1");
    expect(await store.listActive()).toEqual(["u1"]);
    await store.disconnect("u1");
    expect(await store.listActive()).toEqual(["u1"]);
    await store.disconnect("u1");
    expect(await store.listActive()).toEqual([]);
  });

  it("readStates devuelve estado vacío para usuarios desconocidos", async () => {
    const store = new InMemoryPresenceStore();
    expect(await store.readStates(["nadie"])).toEqual({ nadie: { connections: 0, manual: null, idle: false } });
    expect(await store.readStates([])).toEqual({});
  });

  it("markIdleIfInactive marca una sola vez, solo con conexiones y actividad vieja", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    await store.touch("u1", 1000);

    expect(await store.markIdleIfInactive("u1", 500)).toBe(false); // todavia activo
    expect(await store.markIdleIfInactive("u1", 2000)).toBe(true); // transicion
    expect(await store.markIdleIfInactive("u1", 2000)).toBe(false); // ya estaba
    expect((await store.readStates(["u1"])).u1.idle).toBe(true);
  });

  it("touch quita la marca de inactivo", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    await store.touch("u1", 1000);
    await store.markIdleIfInactive("u1", 2000);

    await store.touch("u1", 3000);

    expect((await store.readStates(["u1"])).u1.idle).toBe(false);
  });

  it("no marca inactivo a un usuario sin conexiones", async () => {
    const store = new InMemoryPresenceStore();
    expect(await store.markIdleIfInactive("u1", 2000)).toBe(false);
  });

  it("la elección manual se guarda y al cerrar la última conexión vuelve a automática", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    await store.setManual("u1", "dnd");
    expect((await store.readStates(["u1"])).u1.manual).toBe("dnd");

    await store.disconnect("u1");

    expect((await store.readStates(["u1"])).u1.manual).toBeNull();
  });

  it("setManual(null) vuelve a automática sin cerrar conexiones", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    await store.setManual("u1", "invisible");
    await store.setManual("u1", null);
    expect((await store.readStates(["u1"])).u1.manual).toBeNull();
  });

  it("swapPublished devuelve el anterior y guarda el nuevo", async () => {
    const store = new InMemoryPresenceStore();
    expect(await store.swapPublished("u1", "online")).toBeNull();
    expect(await store.swapPublished("u1", "idle")).toBe("online");
    expect(await store.swapPublished("u1", "idle")).toBe("idle");
  });

  it("forgetActive saca al usuario del conjunto de activos", async () => {
    const store = new InMemoryPresenceStore();
    await store.connect("u1");
    await store.forgetActive("u1");
    expect(await store.listActive()).toEqual([]);
  });

  it("ping y close no fallan", async () => {
    const store = new InMemoryPresenceStore();
    await expect(store.ping()).resolves.toBeUndefined();
    await expect(store.close()).resolves.toBeUndefined();
  });
});
