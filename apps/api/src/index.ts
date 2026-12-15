import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { ZodError } from "zod";
import { migrate } from "@harbor/db";
import { sql } from "./db.js";
import { env } from "./env.js";
import { registerRoutes } from "./routes.js";
import { supervise } from "./runtime.js";

const app = Fastify({ logger: true });

app.setErrorHandler((error: unknown, _request, reply) => {
  if (error instanceof ZodError) {
    return reply.code(400).send({ error: "invalid_request", issues: error.issues });
  }
  const known = error as { statusCode?: number; message?: string };
  const statusCode = known.statusCode;
  if (statusCode && statusCode < 500) return reply.code(statusCode).send({ error: known.message });
  app.log.error(error);
  return reply.code(500).send({ error: "internal" });
});

await app.register(cors, { origin: true });
await app.register(websocket);
await migrate(sql);
await registerRoutes(app);
await supervise();

const address = await app.listen({ port: env.harborPort, host: "0.0.0.0" });
app.log.info(`harbor listening on ${address}`);
