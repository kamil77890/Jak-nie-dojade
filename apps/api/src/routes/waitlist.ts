import type { JoinWaitlistResponse, WaitlistEntryResponse } from "@pas/shared";
import type { FastifyInstance } from "fastify";
import { ValidationError } from "../errors";
import type { WaitlistService } from "../waitlist";
import type { Guard } from "./events";

interface WaitlistRouteDependencies {
  waitlist: WaitlistService;
  readGuards: Guard[];
  /** Limit zapisów per IP (IV.A3) + pula zapisów. */
  joinGuards: Guard[];
  /** Wypisanie to zapis, ale bez limitu zapisów na listę — tylko pula. */
  writeGuards: Guard[];
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_EMAIL = 160;
const MAX_NAME = 80;
const MAX_ID = 100;

/**
 * Etap IV, karta A: lista oczekujących.
 *
 * - `POST /api/events/:id/waitlist` → 201 `{ waitlistId, position }` (powtórka tego
 *   samego e-maila → 200 i ten sam wpis); 404 brak wydarzenia; 409 wydarzenie nie jest
 *   wyprzedane; 400 zły e-mail albo imię; 429 limit per IP.
 * - `GET /api/waitlist/:id` → `{ status, position, reservationId?, offerExpiresAt? }`.
 * - `DELETE /api/waitlist/:id` → 200 ze stanem `left` (powtórka też 200); 404 brak wpisu.
 */
export function registerWaitlistRoutes(app: FastifyInstance, dependencies: WaitlistRouteDependencies): void {
  app.post<{ Params: { id: string } }>(
    "/api/events/:id/waitlist",
    { preHandler: dependencies.joinGuards },
    async (request, reply): Promise<JoinWaitlistResponse> => {
      const input = parseJoin(request.body);
      const { entry, created } = dependencies.waitlist.join(
        readId(request.params.id, "Brak identyfikatora wydarzenia."),
        input.email,
        input.customerName,
      );
      reply.code(created ? 201 : 200);
      return { waitlistId: entry.waitlistId, position: entry.position };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/waitlist/:id",
    { preHandler: dependencies.readGuards },
    async (request): Promise<WaitlistEntryResponse> => {
      return dependencies.waitlist.get(readId(request.params.id, "Brak identyfikatora wpisu."));
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/waitlist/:id",
    { preHandler: dependencies.writeGuards },
    async (request): Promise<WaitlistEntryResponse> => {
      return dependencies.waitlist.leave(readId(request.params.id, "Brak identyfikatora wpisu."));
    },
  );
}

function readId(raw: string | undefined, message: string): string {
  const id = raw?.trim() ?? "";
  if (!id || id.length > MAX_ID) throw new ValidationError(message);
  return id;
}

function parseJoin(body: unknown): { email: string; customerName: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("Podaj e-mail, na który wyślemy ofertę miejsca.");
  }
  const raw = body as Record<string, unknown>;
  if (raw.email !== undefined && typeof raw.email !== "string") {
    throw new ValidationError("Podaj poprawny adres e-mail.");
  }
  if (raw.customerName !== undefined && raw.customerName !== null && typeof raw.customerName !== "string") {
    throw new ValidationError("Imię i nazwisko musi być tekstem.");
  }
  const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
  if (!email || email.length > MAX_EMAIL || !EMAIL_PATTERN.test(email)) {
    throw new ValidationError("Podaj poprawny adres e-mail.");
  }
  const name = typeof raw.customerName === "string" ? raw.customerName.normalize("NFC").trim().replace(/\s+/g, " ") : "";
  if (name.length > MAX_NAME) {
    throw new ValidationError("Imię i nazwisko może mieć najwyżej 80 znaków.");
  }
  // Imię jest w kontrakcie, ale nie jest kryterium zapisu: bez niego rezerwacja z oferty
  // dostaje część adresu przed @ (rezerwacja z Etapu I wymaga imienia).
  const customerName = name.length >= 2 ? name : email.slice(0, email.indexOf("@")).slice(0, MAX_NAME) || "Klient";
  return { email, customerName: customerName.length >= 2 ? customerName : `${customerName} (lista)` };
}
