import type { FastifyInstance } from "fastify";
import { GameTicketError, type GameTicketService } from "../services/game-tickets.js";

const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/u;

export async function registerGameTicketRoute(
  app: FastifyInstance,
  service: GameTicketService,
): Promise<void> {
  await app.register(async (routes) => {
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      reply.header("Pragma", "no-cache");
    });
    routes.post("/auth/game-ticket", async (request, reply) => {
      const match = typeof request.headers.authorization === "string"
        ? bearerPattern.exec(request.headers.authorization)
        : null;
      if (!match) return reply.code(401).send({ error: "authentication_failed" });
      try {
        return reply.code(200).send(await service.issue(match[1]!, request.ip));
      } catch (error) {
        if (error instanceof GameTicketError && error.code === "authentication_failed") {
          return reply.code(401).send({ error: "authentication_failed" });
        }
        if (error instanceof GameTicketError && error.code === "account_not_ready") {
          return reply.code(403).send({ error: "account_not_ready" });
        }
        return reply.code(503).send({ error: "ticket_unavailable" });
      }
    });
  });
}
