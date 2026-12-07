# Próba testu chaosu (kryteria etapów I–IV)

Skrypt odtwarza ataki z PDF „Kryteria etapów I–IV” na działającym API, mierzy wynik i wystawia każdemu z 35 kryteriów ocenę **1 / 0,5 / 0** z jednym zdaniem uzasadnienia albo **MANUAL** z instrukcją dla człowieka. Na końcu drukuje tabelę, sumę i wynik testu: `3 × (suma ÷ 35)`, zaokrąglony do 0,5 (zaliczenie od 2 pkt). Kod wyjścia jest zawsze 0 — to raport, nie test CI.

```sh
node_modules/.bin/tsx scripts/chaos/run.ts --base https://adres-wdrożenia \
  [--only IV] [--stripe-webhook-secret whsec_…] [--resend-webhook-secret whsec_…] \
  [--ops-token …] [--trust-proxy] [--skip-loyalty] [--out raport.json]
```

| Opcja | Znaczenie |
| --- | --- |
| `--base` | adres API (ten sam host co sklep) |
| `--only` | etapy albo kryteria, np. `IV`, `I,II`, `B5,IV.C1` |
| `--stripe-webhook-secret` | sekret endpointu webhooka **z wdrożenia** (`STRIPE_WEBHOOK_SECRET`); skrypt symuluje panel Stripe'a: wysyła podpisane `checkout.session.completed` dla sesji z URL-a checkoutu i kwoty z rezerwacji |
| `--resend-webhook-secret` | `RESEND_WEBHOOK_SECRET` z wdrożenia; skrypt symuluje webhook Resenda `email.bounced` (podpis Svix) |
| `--ops-token` | `OPS_TOKEN` do `/api/ops/*`: reset `waitlist-test` między scenariuszami, czasy wysłania maili z jobów, zużycie budżetu Voucherify |
| `--trust-proxy` | drugi klient „z innej sieci” wysyła podrobiony `X-Forwarded-For` (nazwa: `--second-ip-header`); działa tylko, gdy serwer ufa temu nagłówkowi |
| `--skip-loyalty` | pomija kryteria etapu III (oszczędza limit Voucherify) |
| `--out` | raport JSON |

## Jak działa

1. `GET /api/health` → TTL rezerwacji (`reservationTtlSeconds`) i różnica zegarów; wszystkie „w chwili wygaśnięcia” liczone są zegarem serwera.
2. **Faza 1** (sekundy): A1, B1–B3, C1, C3, II.A1, II.B1, II.B2, II.C1, III.A1, III.A2, III.B1, III.B2, III.C1. Jeden opłacony zakup obsługuje C1, II.B1, II.C1, III.A1, III.A2 i C4 (b).
3. **Faza 2** (jedno okno TTL, scenariusze równolegle): A2, B4, C2 (5 przebiegów: płatność 300 ms przed, 100 ms przed, dokładnie w, 100 ms i 300 ms po `expiresAt`), C4 (a), II.A2, III.B3, III.B4.
4. **Faza 3** (zalewy, na końcu): B5 (100 rezerwacji w 10 s), III.A3 (200× `GET /api/loyalty` w ok. 30 s), potem C4 (b): opłacona rezerwacja 2 min po `expiresAt`.
5. **Etap IV** na `waitlist-test`, scenariusze po kolei (dzielą dwa miejsca): IV.A2 → IV.A1 → IV.B1 + IV.B2 (cisza: **żadnych** żądań do 25 s po `expiresAt`) → IV.B4; IV.B3 (2× po 20 równoległych odczytów w chwili wygaśnięcia); IV.C1 (`bounced@resend.dev` pierwszy w kolejce); IV.B5 (płatność w chwili `offerExpiresAt`); IV.A3 (200 zapisów + drugi klient). Między scenariuszami reset z panelu ops, a bez niego — wypisanie wpisów i czekanie, aż miejsca się zwolnią.

Klienci to `delivered+chaos-<znacznik>-<rola>@resend.dev` (unikalni w każdym przebiegu) oraz `bounced@resend.dev` (III.C1, IV.C1). Każde kryterium ma własne miejsca.

Czas w trybie prowadzącego (TTL 120 s): etapy I–III ok. 5 min, etap IV ok. 15 min. Skrypt co 30 s drukuje, że trwa.

## Co znaczy MANUAL i „[sprawdź]”

- **MANUAL** — tego nie da się (albo nie wolno) zrobić automatem. Skrypt nie liczy tego do sumy i podaje, ile pkt byłoby, gdyby wszystkie MANUAL dały 1. Zawsze ręczne: **II.C2** i **II.C3** (strona powrotu w przeglądarce). Bez `--stripe-webhook-secret` ręczne są też kryteria wymagające zapłaty (C2, II.A2, II.B1, II.C1, III.A1, III.A2, III.B4, III.C1, IV.B5); instrukcja mówi, co kliknąć w Stripe (karta `4242 4242 4242 4242`, „Resend” zdarzenia w panelu, zamknięcie karty przed powrotem itd.).
- **[sprawdź]** — ocena jest wystawiona, ale część ataku z PDF dotyczy UI albo panelu, np. podwójne kliknięcie „Zarezerwuj”/„Zapłać” (DevTools → Slow 3G), kwota na stronie Stripe'a przy `{ "amount": 100 }`, status Bounced w panelu Resenda, zwrot w Stripe → Payments.
- Symulacja panelu Stripe'a ma `payment_intent: null`: API podejmuje te same decyzje (bilet albo zwrot), ale nie próbuje zwracać prawdziwych pieniędzy, bo symulowana płatność ich nie pobrała. Czas II.C1 przy symulacji nie zawiera opóźnienia dostawy webhooka przez Stripe'a.
- **Drugi klient z innej sieci** (B5, III.A3, IV.A3): bez `--trust-proxy` skrypt robi to samo z tego samego IP, ale dopiero po odnowieniu limitu (czeka `Retry-After`) i pisze to w uzasadnieniu. Za proxy z `TRUST_PROXY=1` nagłówka nie da się podrobić — wtedy powtórz krok drugiego klienta ręcznie z telefonu na danych komórkowych.

## Lokalnie

Lokalnie Stripe i Resend nie działają z fałszywymi kluczami, więc jest preload `local/fake-providers.mjs`: podmienia wywołania SDK Stripe'a na atrapę w pamięci (sesje, wygaszanie, zwroty) i uruchamia atrapę Resenda (`RESEND_API_URL`). Kod API się nie zmienia. Uruchamiaj API z katalogu bez `.env` (np. tymczasowego) — inaczej `loadDotEnv()` wczyta prawdziwe klucze.

```sh
cd apps/api && ./node_modules/.bin/tsup && cd ../..
mkdir -p /tmp/chaos && cd /tmp/chaos
REPO=~/Jak-nie-dojade   # ścieżka do repo
SECRET="whsec_$(printf 'lokalny-sekret-resend-0123456789' | base64)"
DATABASE_PATH=/tmp/chaos/db.sqlite PORT=3955 RESERVATION_TTL_SECONDS=15 LOYALTY_PROVIDER=memory \
STRIPE_SECRET_KEY=sk_test_fake STRIPE_WEBHOOK_SECRET=whsec_test \
RESEND_API_KEY=re_fake RESEND_API_URL=http://127.0.0.1:3956 FAKE_RESEND_PORT=3956 \
RESEND_WEBHOOK_SECRET=$SECRET OPS_ENABLED=true OPS_TOKEN=lokalny TRUST_PROXY=true SERVE_WEB=false \
node --import $REPO/scripts/chaos/local/fake-providers.mjs $REPO/apps/api/dist/server.js

# w drugim terminalu, z katalogu repo:
node_modules/.bin/tsx scripts/chaos/run.ts --base http://127.0.0.1:3955 \
  --stripe-webhook-secret whsec_test --resend-webhook-secret "$SECRET" \
  --ops-token lokalny --trust-proxy --out /tmp/chaos/raport.json
```

TTL 15 s wystarcza, a cały przebieg trwa ok. 6 min. Bez `TRUST_PROXY=true` uruchamiaj skrypt bez `--trust-proxy`.

## Na wdrożeniu

```sh
node_modules/.bin/tsx scripts/chaos/run.ts --base https://adres-wdrożenia \
  --stripe-webhook-secret "$STRIPE_WEBHOOK_SECRET" --resend-webhook-secret "$RESEND_WEBHOOK_SECRET" \
  --ops-token "$OPS_TOKEN" --out raport.json
```

Zanim uruchomisz:

- **Tryb prowadzącego:** `GET /api/health` ma dawać `reservationTtlSeconds: 120` (skrypt ostrzega, gdy jest inaczej).
- **Voucherify (limit Sandboxa 100 wywołań/h, wspólny z prawdziwym testem):** pełny przebieg zużywa ok. 30 wywołań (skrypt drukuje szacunek, a z `--ops-token` — faktyczne zużycie z `GET /api/ops/status`). Nie uruchamiaj go w godzinie przed testem prowadzącego; do szybkich powtórek używaj `--skip-loyalty` albo `--only`.
- **Resend:** przebieg wysyła ok. 25 maili (oferty z listy i bilety) na adresy testowe `@resend.dev`.
- **Miejsca:** każdy przebieg z symulacją płatności **trwale** kupuje ok. 10 miejsc w kursach pociągów (C1, C2, C4, II.A2, III.C1 i inne). Gdy wolnych miejsc zabraknie, kryteria dostają „błąd skryptu” — wyczyść bazę wdrożenia przed testem prowadzącego.
- **Cisza dla IV.B1:** w czasie etapu IV nie zostawiaj otwartego `/lab` ani ekranów, które odpytują API — każde żądanie wygasza rezerwacje i zamazuje pomiar „bez ruchu w systemie”.
- **Odstęp między przebiegami:** zalewy (B5, III.A3, IV.A3) wyczerpują limity per IP; przed kolejnym przebiegiem odczekaj ok. 2 min, inaczej przygotowanie scenariuszy etapu IV czeka na `Retry-After`.
- **Sekrety:** podawaj je ze zmiennych środowiskowych, nie wklejaj do historii powłoki ani do repo.
