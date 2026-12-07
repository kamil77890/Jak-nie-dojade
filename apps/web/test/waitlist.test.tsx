// @vitest-environment jsdom
import { installDom, json } from "./dom";
import { EVENTS } from "@pas/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { loadReservation } from "../src/lib/session";

installDom();

const waitlistEvent = EVENTS.find((event) => event.id === "waitlist-test")!;
const demoEvent = EVENTS[0]!;

type Handler = (method: string, path: string, body: unknown) => Response | Promise<Response>;

function stubApi(handler: Handler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (path === "/api/health") return json(200, { ok: true, reservationTtlSeconds: 120 });
    return handler(method, path, body);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: path }]}>
      <App />
    </MemoryRouter>,
  );
}

const soldOutDetail = () => json(200, { event: waitlistEvent, takenSeats: ["1-1", "1-2"], soldOut: true });

describe("Etap IV — lista oczekujących na wyprzedanym kursie", () => {
  it("plan dwóch miejsc renderuje się, a wolny kurs nie pokazuje listy", async () => {
    stubApi((_method, path) =>
      path === "/api/events/waitlist-test"
        ? json(200, { event: waitlistEvent, takenSeats: [], soldOut: false })
        : json(404, { error: "NOT_FOUND" }),
    );
    renderAt("/events/waitlist-test");
    await screen.findByRole("button", { name: /Wagon 1, miejsce 1/ });
    expect(screen.getByRole("button", { name: /Wagon 1, miejsce 2/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Powiadom mnie" })).toBeNull();
  });

  it("zapis → miejsce w kolejce → wypisanie", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    let left = false;
    stubApi((method, path, body) => {
      calls.push({ method, path, body });
      if (path === "/api/events/waitlist-test") return soldOutDetail();
      if (path === "/api/events/waitlist-test/waitlist" && method === "POST") {
        return json(201, { waitlistId: "wl-1", position: 3 });
      }
      if (path === "/api/waitlist/wl-1" && method === "GET") {
        return json(200, { waitlistId: "wl-1", eventId: "waitlist-test", status: left ? "left" : "waiting", position: 3 });
      }
      if (path === "/api/waitlist/wl-1" && method === "DELETE") {
        left = true;
        return json(200, { waitlistId: "wl-1", eventId: "waitlist-test", status: "left", position: 0 });
      }
      return json(404, { error: "NOT_FOUND" });
    });

    renderAt("/events/waitlist-test");
    const join = await screen.findByRole("button", { name: "Powiadom mnie" });
    fireEvent.change(screen.getByLabelText("Imię i nazwisko"), { target: { value: "Ewa Nowak" } });
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "delivered+ewa@resend.dev" } });
    fireEvent.click(join);

    await screen.findByText(/miejsce 3 w kolejce/);
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      customerName: "Ewa Nowak",
      email: "delivered+ewa@resend.dev",
    });
    expect(window.localStorage.getItem("pas.waitlist.waitlist-test")).toBe("wl-1");

    fireEvent.click(screen.getByRole("button", { name: "Wypisz mnie" }));
    await screen.findByRole("button", { name: "Powiadom mnie" });
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/waitlist/wl-1")).toBe(true);
    expect(window.localStorage.getItem("pas.waitlist.waitlist-test")).toBeNull();
  });

  it("oferta pokazuje godzinę i link do płatności", async () => {
    window.localStorage.setItem("pas.waitlist.waitlist-test", "wl-2");
    stubApi((_method, path) => {
      if (path === "/api/events/waitlist-test") return soldOutDetail();
      if (path === "/api/waitlist/wl-2") {
        return json(200, {
          waitlistId: "wl-2",
          eventId: "waitlist-test",
          status: "offered",
          position: 0,
          reservationId: "res-offer",
          offerExpiresAt: "2026-12-06T21:30:00.000Z",
        });
      }
      return json(404, { error: "NOT_FOUND" });
    });
    renderAt("/events/waitlist-test");
    await screen.findByText(/Zwolniło się miejsce/);
    expect(screen.getByText(/czeka na Ciebie do 22:30/)).toBeTruthy();
    const link = screen.getByRole("link", { name: /Przejdź do płatności/ });
    expect(link.getAttribute("href")).toBe("/reservations/res-offer");
  });

  it("409 EVENT_NOT_SOLD_OUT odświeża plan", async () => {
    let detailCalls = 0;
    stubApi((method, path) => {
      if (path === "/api/events/waitlist-test") {
        detailCalls += 1;
        return detailCalls === 1 ? soldOutDetail() : json(200, { event: waitlistEvent, takenSeats: ["1-1"], soldOut: false });
      }
      if (path === "/api/events/waitlist-test/waitlist" && method === "POST") {
        return json(409, { error: "EVENT_NOT_SOLD_OUT", message: "Wolne miejsca." });
      }
      return json(404, { error: "NOT_FOUND" });
    });
    renderAt("/events/waitlist-test");
    const join = await screen.findByRole("button", { name: "Powiadom mnie" });
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(join);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Powiadom mnie" })).toBeNull());
    expect(detailCalls).toBeGreaterThanOrEqual(2);
  });
});

describe("Etap IV — płatność z linku w mailu", () => {
  it("bez zapisanej rezerwacji ekran wczytuje ją z /details i pokazuje płatność", async () => {
    const expiresAt = new Date(Date.now() + 2 * 60_000).toISOString();
    stubApi((_method, path) => {
      if (path === "/api/reservations/res-mail/details") {
        return json(200, {
          reservationId: "res-mail",
          eventId: demoEvent.id,
          seatId: "5-3",
          customerName: "Ola Mail",
          email: "delivered+ola@resend.dev",
          expiresAt,
          amount: 8900,
          status: "held",
        });
      }
      if (path === `/api/events/${demoEvent.id}`) return json(200, { event: demoEvent, takenSeats: ["5-3"], soldOut: false });
      if (path === "/api/reservations/res-mail") {
        return json(200, { status: "held", amount: 8900, expiresAt, pointsUsed: 0 });
      }
      if (path === "/api/loyalty") return json(200, { email: "delivered+ola@resend.dev", points: 1000 });
      return json(404, { error: "NOT_FOUND" });
    });
    renderAt("/reservations/res-mail");
    await screen.findByText("Wagon 5, miejsce 3 czeka na Ciebie");
    expect(screen.getByText(/delivered\+ola@resend\.dev/)).toBeTruthy();
    expect(loadReservation("res-mail")).toMatchObject({ seatId: "5-3", amount: 8900, customerName: "Ola Mail" });
  });

  it("nieznana rezerwacja → panel „Ta karta nie pamięta rezerwacji”", async () => {
    stubApi(() => json(404, { error: "RESERVATION_NOT_FOUND", message: "Nie znaleziono rezerwacji." }));
    renderAt("/reservations/nie-ma");
    await screen.findByText("Ta karta nie pamięta rezerwacji");
  });
});
