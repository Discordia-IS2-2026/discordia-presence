import request from "supertest";
import { createApp } from "../src/app";
import { ReadinessCheck } from "../src/health";

describe("health", () => {
  it("/livez responde 200 sin depender de nada externo", async () => {
    const res = await request(createApp()).get("/livez");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "alive" });
  });

  it("/readyz responde 200 si todas las dependencias estan bien", async () => {
    const checks: ReadinessCheck[] = [{ name: "redis", check: async () => undefined }];
    const res = await request(createApp({ readiness: checks })).get("/readyz");
    expect(res.status).toBe(200);
  });

  it("/readyz responde 503 con la razon si Redis no responde", async () => {
    const checks: ReadinessCheck[] = [{ name: "redis", check: async () => { throw new Error("sin conexion"); } }];
    const res = await request(createApp({ readiness: checks })).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.body.reasons).toEqual(["redis: sin conexion"]);
  });
});
