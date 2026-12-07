import type { WaitlistEntryResponse } from "@pas/shared";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { ApiRequestError, getWaitlistEntry, joinWaitlist, leaveWaitlist } from "../lib/api";
import { describeApiError } from "../lib/errors";
import { timeFromIso } from "../lib/format";
import { loadPassenger, savePassenger } from "../lib/session";
import { InlineAlert } from "./Feedback";
import { ArrowRight } from "./Icons";

const POLL_MS = 5_000;
const STORAGE_PREFIX = "pas.waitlist.";

function loadWaitlistId(eventId: string): string | null {
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${eventId}`);
  } catch {
    return null;
  }
}

function saveWaitlistId(eventId: string, waitlistId: string | null): void {
  try {
    if (waitlistId) window.localStorage.setItem(`${STORAGE_PREFIX}${eventId}`, waitlistId);
    else window.localStorage.removeItem(`${STORAGE_PREFIX}${eventId}`);
  } catch {
    // Bez zapisu — stan zostaje do odświeżenia strony.
  }
}

interface WaitlistPanelProps {
  eventId: string;
  /** Kurs nie jest już wyprzedany (409 przy zapisie) — strona odświeża plan. */
  onSeatsFreed: () => void;
}

/**
 * Etap IV, karta A: lista oczekujących na wyprzedanym kursie. „Powiadom mnie” zapisuje
 * e-mail, potem pokazujemy miejsce w kolejce i „Wypisz mnie”. Stan odpytujemy co 5 s:
 * gdy miejsce się zwolni, wpis dostaje ofertę z linkiem do płatności.
 */
export function WaitlistPanel({ eventId, onSeatsFreed }: WaitlistPanelProps) {
  const [waitlistId, setWaitlistId] = useState<string | null>(() => loadWaitlistId(eventId));
  const [entry, setEntry] = useState<WaitlistEntryResponse | null>(null);
  const [form, setForm] = useState(() => loadPassenger());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (id: string) => {
      try {
        const current = await getWaitlistEntry(id);
        setEntry(current);
        setError(null);
      } catch (caught) {
        if (caught instanceof ApiRequestError && caught.status === 404) {
          saveWaitlistId(eventId, null);
          setWaitlistId(null);
          setEntry(null);
          return;
        }
        setError(describeApiError(caught));
      }
    },
    [eventId],
  );

  useEffect(() => {
    if (!waitlistId) return;
    void refresh(waitlistId);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh(waitlistId);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [waitlistId, refresh]);

  async function handleJoin(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const passenger = { customerName: form.customerName.trim(), email: form.email.trim() };
      const joined = await joinWaitlist(eventId, passenger);
      savePassenger(passenger);
      saveWaitlistId(eventId, joined.waitlistId);
      setWaitlistId(joined.waitlistId);
      setEntry({ waitlistId: joined.waitlistId, eventId, status: "waiting", position: joined.position });
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.code === "EVENT_NOT_SOLD_OUT") onSeatsFreed();
      setError(describeApiError(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleLeave() {
    if (!waitlistId) return;
    setBusy(true);
    setError(null);
    try {
      await leaveWaitlist(waitlistId);
      saveWaitlistId(eventId, null);
      setWaitlistId(null);
      setEntry(null);
    } catch (caught) {
      setError(describeApiError(caught));
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    saveWaitlistId(eventId, null);
    setWaitlistId(null);
    setEntry(null);
  }

  const status = waitlistId ? entry?.status ?? null : null;

  return (
    <section className="card p-6 sm:p-10" aria-labelledby="waitlist-title">
      <p className="text-[14px] font-semibold uppercase tracking-[0.08em] text-muted">Wyprzedane</p>
      <h2 id="waitlist-title" className="mt-2 text-[clamp(26px,3vw,34px)] font-extrabold leading-tight condensed">
        Lista oczekujących
      </h2>

      {error ? <InlineAlert>{error}</InlineAlert> : null}

      {!waitlistId || status === "left" ? (
        <form className="mt-4 grid max-w-[560px] gap-4" onSubmit={(event) => void handleJoin(event)}>
          <p className="text-[16px] text-muted">
            Wszystkie miejsca są kupione albo zarezerwowane. Zapisz się — gdy ktoś nie zapłaci, miejsce dostanie
            pierwsza osoba z kolejki, a link do płatności wyślemy mailem.
          </p>
          <label className="grid gap-1 text-[15px] font-semibold">
            Imię i nazwisko
            <input
              className="field-input"
              name="customerName"
              maxLength={80}
              autoComplete="name"
              value={form.customerName}
              onChange={(event) => setForm({ ...form, customerName: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-[15px] font-semibold">
            E-mail
            <input
              className="field-input"
              name="email"
              type="email"
              inputMode="email"
              maxLength={160}
              autoComplete="email"
              required
              value={form.email}
              onChange={(event) => setForm({ ...form, email: event.target.value })}
            />
          </label>
          <div>
            <button type="submit" className="btn btn-primary" disabled={busy} aria-busy={busy}>
              Powiadom mnie
            </button>
          </div>
        </form>
      ) : status === null ? (
        <p className="mt-4 text-[16px] text-muted" role="status">
          Sprawdzamy Twoje miejsce w kolejce…
        </p>
      ) : status === "waiting" ? (
        <div className="mt-4 grid gap-4">
          <p className="text-[18px]" role="status">
            Jesteś na liście: <strong className="font-extrabold">miejsce {entry?.position} w kolejce</strong>.
          </p>
          <p className="text-[15px] text-muted">
            Gdy miejsce się zwolni, dostaniesz maila z linkiem do płatności. Ta strona też sama pokaże ofertę.
          </p>
          <div>
            <button type="button" className="btn btn-ghost" onClick={() => void handleLeave()} disabled={busy}>
              Wypisz mnie
            </button>
          </div>
        </div>
      ) : status === "offered" && entry?.reservationId ? (
        <div className="mt-4 grid gap-4">
          <p className="text-[18px]" role="status">
            <strong className="font-extrabold">Zwolniło się miejsce</strong> — czeka na Ciebie do{" "}
            {entry.offerExpiresAt ? timeFromIso(entry.offerExpiresAt) : "—"}.
          </p>
          <div className="flex flex-wrap gap-3">
            <Link className="btn btn-primary" to={`/reservations/${entry.reservationId}`} viewTransition>
              Przejdź do płatności
              <ArrowRight size={16} />
            </Link>
            <button type="button" className="btn btn-ghost" onClick={() => void handleLeave()} disabled={busy}>
              Wypisz mnie
            </button>
          </div>
        </div>
      ) : status === "done" ? (
        <div className="mt-4 grid gap-4">
          <p className="text-[18px]" role="status">
            <strong className="font-extrabold">Masz bilet</strong> — miejsce z listy oczekujących jest opłacone.
          </p>
          {entry?.reservationId ? (
            <div>
              <Link className="btn btn-primary" to={`/reservations/${entry.reservationId}/payment/success`} viewTransition>
                Pokaż bilet
              </Link>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mt-4 grid gap-4">
          <p className="text-[18px]" role="status">
            Oferta minęła — miejsce przeszło do następnej osoby z kolejki.
          </p>
          <div>
            <button type="button" className="btn btn-ghost" onClick={startOver}>
              Zapisz się ponownie
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
