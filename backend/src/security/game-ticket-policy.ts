import type { TicketEnvironment } from "../repositories/tickets.js";

const audienceByEnvironment: Readonly<Record<TicketEnvironment, string>> = Object.freeze({
  development: "skymp:development:veloria-one",
  test: "skymp:test:veloria-one",
  production: "skymp:production:veloria-one",
});

export function approvedGameTicketAudience(environment: string): string | null {
  if (!Object.hasOwn(audienceByEnvironment, environment)) return null;
  return audienceByEnvironment[environment as TicketEnvironment];
}
