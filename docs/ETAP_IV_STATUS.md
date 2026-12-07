# Etap IV — status wdrożenia

Zakres: lista oczekujących na wyprzedanym kursie, oferta miejsca dla pierwszej osoby (zwykła rezerwacja z Etapu I), mail z linkiem do zapłaty przez Resend i przekazanie miejsca dalej, gdy osoba nie zapłaci albo mail nie dojdzie. Etapy I–III działają bez zmian (płatność punktami działa też za miejsce z listy). Kontrakt: [`CONTRACT.md` §12](../CONTRACT.md#12-etap-iv--lista-oczekujących).

## Co działa

| Obszar | Realizacja |
| --- | --- |
| Wydarzenie testowe | `waitlist-test` — jeden wagon, dokładnie dwa miejsca (`1-1`, `1-2`), cena jak w wariancie Pociąg |
| `soldOut` | `GET /api/events` i `GET /api/events/:id`: każde miejsce kupione albo z ważną rezerwacją |
| Zapis | `POST /api/events/:id/waitlist` → `201 { waitlistId, position }`; ten sam e-mail → `200` i ten sam wpis (unikalny indeks `(event_id, email)` dla `waiting`/`offered`) |
| Stan | `GET /api/waitlist/:id` → `{ status, position, reservationId?, offerExpiresAt? }`, zawsze po przeliczeniu stanu |
| Wypisanie | `DELETE /api/waitlist/:id` → `left`; osoba z ofertą oddaje miejsce od razu następnej |
| Oferta | `WaitlistService.reconcileLocked` w jednej transakcji: wygasłe oferty → `missed`, kupione → `done`, wolne miejsca → rezerwacja + `offered` + job maila |
| Bez ruchu w systemie | `WaitlistPromoter` co 1 s (proces API), worker co 250 ms → mail ≤ ~2 s po `expiresAt` |
| Mail | job `send-waitlist-offer`: kurs, miejsce, cena, link `PUBLIC_URL/reservations/<id>`, godzina końca oferty (czas polski); tag `waitlist_id` |
| Odbity mail | `POST /api/webhooks/resend` (podpis Svix) — `email.bounced`/`email.failed` → `missed`, rezerwacja wygasa, oferta dalej w tej samej transakcji |
| Link z maila | `GET /api/reservations/:id/details` — ekran płatności buduje się bez stanu w przeglądarce (inne urządzenie) |
| Limit | `POST …/waitlist` per IP: 20 na start i 10/min → `429` z `Retry-After`; `400` oddaje żeton |
| Panel ops | `POST /api/ops/waitlist/waitlist-test/reset` i przycisk w `/lab` — czysty start scenariusza |

## Decyzje projektowe

1. **Oferta = zwykła rezerwacja.** Ten sam TTL, ten sam checkout (z punktami), ten sam webhook. Nie ma osobnego „trzymania miejsca” — unikalny indeks miejsca z Etapu I gwarantuje jednego właściciela także przy wyścigu z płatnością (IV.B5).
2. **Hook w wygaszaniu rezerwacji.** `BookingService.expireStale` woła `reconcileLocked` w tej samej transakcji, więc zwolnione miejsce nie ma chwili „wolne dla wszystkich”, dopóki ktoś czeka. Zwykła rezerwacja tego miejsca dostaje wtedy `409`.
3. **Własny timer zamiast crona.** Vercel Cron na darmowym planie działa raz dziennie; API to stały proces (Fastify + SQLite), więc `setInterval` co 1 s wystarcza. Warunek: host nie usypia procesu (patrz „Przed testem”).
4. **Job w transakcji z ofertą.** Nie ma oferty bez maila ani maila bez oferty. Worker sprawdza ofertę tuż przed wysyłką — osoba, która się wypisała albo której oferta minęła, maila nie dostaje.
5. **Odbicie po `email_id`.** Odbicie maila z biletem (Etap III, `bounced@resend.dev`) ma inne `email_id` i niczego nie zmienia. Dopasowanie po adresie tylko wtedy, gdy zdarzenie nie niesie `email_id`.
6. **Dev bez Resenda.** Bez `RESEND_API_KEY` nikt nie przyśle webhooka, więc adres testowy `bounced@resend.dev` odbija od razu — lokalnie da się przejść IV.C1.
7. **`customerName` opcjonalne.** Kryteria nie sprawdzają imienia; bez niego rezerwacja z oferty dostaje część adresu przed `@` zamiast odmowy.

## Mapa kryteriów I–IV

Stan po audycie (`main` d51e873 + ta gałąź). „Test” wskazuje plik w `apps/api/test/`.

| Kryterium | Mechanizm | Test |
| --- | --- | --- |
| A1 zły GET | `404 EVENT_NOT_FOUND` | `events.test.ts` |
| A2 obietnice czasowe | leniwe wygaszanie przy każdym odczycie + przebieg co 1 s | `reservations.test.ts` |
| B1 idempotentność | ta sama rezerwacja dla identycznego requestu (201 → 200), przycisk zablokowany w UI | `chaos.test.ts` |
| B2 wyścigi | `BEGIN IMMEDIATE` + unikalny indeks miejsca | `chaos.test.ts` |
| B3 zły request | walidacja przed zapisem, `400`/`404` | `reservations.test.ts` |
| B4 obietnice czasowe | wygaszanie w transakcji nowej rezerwacji | `reservations.test.ts` |
| B5 nadmiar ruchu | limit per IP 40 + 4/s, `429` z `Retry-After` | `chaos.test.ts`, `overload.test.ts` |
| C1 idempotentność | jedna otwarta sesja na rezerwację; brak nagłówka → klucz serwera | `payments.test.ts` |
| C2 wyścigi | unikalny indeks; spóźniona płatność → zwrot | `payments.test.ts` |
| C3 zły request | `404`, brak sesji | `payments.test.ts` |
| C4 obietnice czasowe | `409 RESERVATION_EXPIRED`; opłacona nie wygasa | `payments.test.ts` |
| II.A1 | kwota zawsze z bazy; opłacona → `409` | `payments.test.ts` |
| II.A2 | płatność po czasie → zwrot + uczciwy komunikat | `payments.test.ts` |
| II.B1 | `stripe_events` + `paid_session_id` | `payments.test.ts` |
| II.B2 | podpis → `400`; `stripe trigger` → `200` bez zmian | `payments.test.ts`, `points-refund.test.ts` |
| II.C1 | bilet z webhooka, nie ze strony powrotu | `payments.test.ts` |
| II.C2 / II.C3 | strona powrotu tylko czyta, odpytuje co 1,5 s | `apps/web/test` |
| III.A1 | `points_awarded_at`, jeden job | `loyalty.test.ts` |
| III.A2 | worker nalicza punkty przed mailem | `loyalty.test.ts` |
| III.A3 | limit 30 + 20/min per IP; stare saldo do 2 h zamiast `503` | `loyalty-limits.test.ts` |
| III.B1 | `400`/`409` przed Voucherify i Stripe'em | `loyalty.test.ts` |
| III.B2 | blokada pobrań per e-mail + świeże saldo | `loyalty-criteria.test.ts` |
| III.B3 | zamiatanie co 2 s: wygaszenie sesji + zwrot punktów | `points-sweep.test.ts` |
| III.B4 | wygaszenie sesji po czasie; spóźniona płatność → zwrot pieniędzy i punktów | `points-sweep.test.ts` |
| III.C1 | punkty niezależne od maila | `loyalty.test.ts` |
| IV.A1 | unikalny indeks wpisu, ten sam `waitlistId` i pozycja | `waitlist.test.ts` |
| IV.A2 | `409`/`404`/`400`, `DELETE` → `404` | `waitlist.test.ts` |
| IV.A3 | limit per IP → `429` z `Retry-After` | `waitlist.test.ts` |
| IV.B1 | `WaitlistPromoter` co 1 s | `waitlist.test.ts` (sterowany zegar i prawdziwe timery) |
| IV.B2 | pary wolne miejsce ↔ kolejna osoba | `waitlist.test.ts` |
| IV.B3 | jedna transakcja, job z ofertą | `waitlist.test.ts` |
| IV.B4 | `missed` po `offerExpiresAt`, wypisani pominięci | `waitlist.test.ts` |
| IV.B5 | unikalny indeks + zwrot spóźnionej płatności | `waitlist.test.ts` |
| IV.C1 | webhook `email.bounced` → `missed` + oferta dalej | `waitlist.test.ts` |

## Przed testem (checklista lidera)

1. **Host bez usypiania.** IV.B1 wymaga działającego procesu bez ruchu (darmowe plany Render usypiają po 15 min bezczynności — wtedy nie wyjdzie żaden mail). Plan bez usypiania albo zewnętrzny ping `GET /api/health` co kilka minut.
2. **TTL:** `RESERVATION_TTL_MINUTES=2`, brak `RESERVATION_TTL_SECONDS`; `GET /api/health` → `reservationTtlSeconds: 120`.
3. **Resend:** `RESEND_API_KEY`, oraz webhook w panelu Resend → Webhooks: `https://<adres>/api/webhooks/resend`, zdarzenia `email.bounced` (i `email.failed`); jego sekret jako `RESEND_WEBHOOK_SECRET`. Bez tego IV.C1 daje 0,5 (oferta przejdzie dalej dopiero po 2 min).
4. **Stripe:** `STRIPE_WEBHOOK_SECRET` z endpointu w panelu (nie z `stripe listen`), inaczej „Resend” z panelu i `stripe trigger` dostaną `400`.
5. **`TRUST_PROXY`** = liczba proxy przed API (np. `1` na Render/Railway). Bez tego wszyscy klienci mają jedno IP i limity (B5, III.A3, IV.A3) blokują wszystkich.
6. **Voucherify:** klucze ustawione; w godzinie przed testem bez prób na tych samych kluczach i bez restartów (limit Sandboxa 100/h liczy dalej). Sprawdź `GET /api/ops/status → loyalty.budget`.
7. **`PUBLIC_URL`** = publiczny adres sklepu (link w mailu z ofertą i powrót ze Stripe'a).
8. **Między scenariuszami etapu IV** — jeśli ktoś kupił miejsce na `waitlist-test`, wydarzenie zostaje z jednym wolnym miejscem. Reset: przycisk w `/lab` albo `POST /api/ops/waitlist/waitlist-test/reset` (panel ops: `OPS_ENABLED=true` i `OPS_TOKEN`).

## Ograniczenia

- Przebieg listy i worker działają w procesie API (jedna instancja, jak SQLite). Gdy proces nie działa, oferta wyjdzie zaraz po starcie.
- Zalew zapisów (IV.A3) zostawia w kolejce wpisy, które przyjęto przed limitem; dostaną oferty po kolei. Do czystego startu kolejnych scenariuszy służy reset w panelu ops.
- Osoba, która zapłaci w chwili wygaśnięcia oferty, a miejsce dostała już następna osoba, dostaje zwrot pieniędzy (i punktów) — następna osoba zachowuje ofertę.
- Status `missed` z powodu odbicia zależy od webhooka Resenda; bez niego oferta przechodzi dalej po TTL.
