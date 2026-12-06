import type { FastifyInstance } from "fastify";
import type { CheckoutService } from "../checkout";
import { HttpError, InvalidSignatureError } from "../errors";
import { InvalidResendSignatureError, verifyResendWebhook } from "../resend-webhook";
import type { WaitlistService } from "../waitlist";

interface WebhookRouteDependencies {
  checkout: CheckoutService;
  /** Etap IV: odbicia maili z ofertą z listy oczekujących. */
  waitlist?: WaitlistService;
  /** whsec_… z panelu Resend (Webhooks); null = webhook Resenda wyłączony. */
  resendWebhookSecret?: string | null;
  clock?: () => number;
}

/** Zdarzenia Resenda, po których oferta przechodzi dalej: mail nie doszedł. */
const UNDELIVERED_EVENTS = new Set(["email.bounced", "email.failed"]);

/**
 * Karta B. Podpis Stripe'a liczy się z surowych bajtów, więc w tym kontekście
 * JSON nie jest parsowany — handler dostaje Buffer dokładnie taki, jaki przyszedł.
 */
export async function registerWebhookRoutes(
  app: FastifyInstance,
  dependencies: WebhookRouteDependencies,
): Promise<void> {
  await app.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
      done(null, body);
    });

    scope.post("/api/webhooks/stripe", async (request) => {
      const signature = request.headers["stripe-signature"];
      if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) {
        throw new InvalidSignatureError();
      }

      const result = await dependencies.checkout.handleWebhook(request.body, signature);
      if (result.outcome?.kind === "refund") {
        request.log.warn(
          {
            eventId: result.eventId,
            reason: result.outcome.reason,
            refunded: result.refunded,
            pointsReturned: result.pointsReturned,
          },
          "Płatność bez biletu — zwrot",
        );
      }
      return { received: true };
    });

    // Etap IV, karta C: Resend zgłasza los wysłanego maila. Odbity mail z ofertą
    // (email.bounced) = osoba missed, a miejsce od razu dostaje następna (IV.C1).
    // Inne zdarzenia i maile spoza listy (np. bilet na bounced@resend.dev) → 200 bez zmian.
    scope.post("/api/webhooks/resend", async (request) => {
      const secret = dependencies.resendWebhookSecret;
      if (!secret) {
        throw new HttpError(503, "MAIL_UNAVAILABLE", "Webhook Resenda nie jest skonfigurowany.", 60);
      }
      if (!Buffer.isBuffer(request.body)) throw new InvalidSignatureError();
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === "string" ? value : undefined;
      };
      let event;
      try {
        event = verifyResendWebhook(
          request.body,
          {
            id: header("svix-id") ?? header("webhook-id"),
            timestamp: header("svix-timestamp") ?? header("webhook-timestamp"),
            signature: header("svix-signature") ?? header("webhook-signature"),
          },
          secret,
          (dependencies.clock ?? Date.now)(),
        );
      } catch (error) {
        if (error instanceof InvalidResendSignatureError) throw new InvalidSignatureError();
        throw error;
      }

      if (UNDELIVERED_EVENTS.has(event.type) && dependencies.waitlist) {
        const changed = dependencies.waitlist.markBounced({
          emailId: event.emailId,
          recipients: event.to,
          ...(event.tags.waitlist_id ? { waitlistId: event.tags.waitlist_id } : {}),
        });
        if (changed) request.log.warn({ emailId: event.emailId }, "Mail z ofertą odbity — oferta przechodzi dalej");
      }
      return { received: true };
    });
  });
}
