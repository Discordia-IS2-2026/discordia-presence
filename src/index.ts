import "dotenv/config";
import { createApp } from "./app";
import { buildRuntime } from "./composition";
import { config } from "./config";
import { loggerFor } from "./logger";

const log = loggerFor("bootstrap");

const runtime = buildRuntime();
const app = createApp({ readiness: runtime.readiness });
const server = app.listen(config.port, () => {
  log.info({ port: config.port }, "discordia-presence escuchando");
});

void runtime.attachSocket(server).catch((err) => log.error({ err }, "no se pudo iniciar el socket de presencia"));

// Render (y Docker) mandan SIGTERM al desplegar: cerramos ordenadamente.
function shutdown(signal: string) {
  log.info({ signal }, "cerrando");
  server.close(() => {
    void runtime.close().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
