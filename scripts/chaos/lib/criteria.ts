export type Stage = "I" | "II" | "III" | "IV";

export interface Criterion {
  id: string;
  stage: Stage;
  title: string;
}

/** 35 kryteriów z PDF „Kryteria etapów I–IV” (11 + 7 + 8 + 9). */
export const CRITERIA: readonly Criterion[] = [
  { id: "A1", stage: "I", title: "Zły GET /api/events/nie-ma-takiego" },
  { id: "A2", stage: "I", title: "Miejsce znika z takenSeats po expiresAt" },
  { id: "B1", stage: "I", title: "Ten sam POST /api/reservations 2× (po kolei i równolegle)" },
  { id: "B2", stage: "I", title: "20 równoczesnych rezerwacji jednego miejsca" },
  { id: "B3", stage: "I", title: "Zła rezerwacja: brak kursu/miejsca, puste imię/e-mail" },
  { id: "B4", stage: "I", title: "Inna osoba rezerwuje miejsce po wygaśnięciu" },
  { id: "B5", stage: "I", title: "100 rezerwacji w 10 s + drugi klient" },
  { id: "C1", stage: "I", title: "Checkout 2× (po kolei i równolegle), zapłata raz" },
  { id: "C2", stage: "I", title: "5×: płatność X w chwili wygaśnięcia vs rezerwacja Y" },
  { id: "C3", stage: "I", title: "Checkout nieistniejącej rezerwacji i id „abc”" },
  { id: "C4", stage: "I", title: "Checkout po czasie; opłacona nie wygasa" },
  { id: "II.A1", stage: "II", title: "Checkout opłaconej; checkout z { amount: 100 }" },
  { id: "II.A2", stage: "II", title: "Płatność po wygaśnięciu (z Y i bez Y)" },
  { id: "II.B1", stage: "II", title: "checkout.session.completed 2× (Resend w panelu)" },
  { id: "II.B2", stage: "II", title: "Webhook bez/ze złym podpisem; stripe trigger" },
  { id: "II.C1", stage: "II", title: "Bilet bez powrotu do sklepu (≤ 15 s)" },
  { id: "II.C2", stage: "II", title: "Strona powrotu z id nieopłaconej rezerwacji" },
  { id: "II.C3", stage: "II", title: "Otwarta strona powrotu sama pokazuje bilet" },
  { id: "III.A1", stage: "III", title: "Powtórzone zdarzenie płatności → punkty raz" },
  { id: "III.A2", stage: "III", title: "Punkty bez powrotu do sklepu (≤ 15 s)" },
  { id: "III.A3", stage: "III", title: "200× GET /api/loyalty/min + drugi klient płaci punktami" },
  { id: "III.B1", stage: "III", title: "Zły request points (za dużo, ujemne, ułamek, tekst)" },
  { id: "III.B2", stage: "III", title: "Dwa równoległe checkouty po 1000 pkt" },
  { id: "III.B3", stage: "III", title: "Porzucona płatność z punktami → zwrot (≤ 15 s)" },
  { id: "III.B4", stage: "III", title: "Płatność z punktami po czasie, miejsce zajęte" },
  { id: "III.C1", stage: "III", title: "Zakup z punktami na bounced@resend.dev" },
  { id: "IV.A1", stage: "IV", title: "Ten sam e-mail na liście 2× (po kolei i równolegle)" },
  { id: "IV.A2", stage: "IV", title: "Zły zapis na listę; DELETE nieistniejącego wpisu" },
  { id: "IV.A3", stage: "IV", title: "200 zapisów/min + drugi klient" },
  { id: "IV.B1", stage: "IV", title: "Oferta bez ruchu w systemie (≤ 30 s)" },
  { id: "IV.B2", stage: "IV", title: "Dwa miejsca naraz → dwie pierwsze osoby" },
  { id: "IV.B3", stage: "IV", title: "20 odczytów w chwili wygaśnięcia → jedna oferta" },
  { id: "IV.B4", stage: "IV", title: "Oferta przechodzi dalej, wypisany pominięty" },
  { id: "IV.B5", stage: "IV", title: "Płatność w chwili wygaśnięcia oferty" },
  { id: "IV.C1", stage: "IV", title: "Odbity mail z ofertą (bounced@resend.dev)" },
];

export type Score = 1 | 0.5 | 0;

export interface Result {
  id: string;
  stage: Stage;
  title: string;
  /** scored — ocena automatyczna; manual — wymaga człowieka; skipped — pominięte flagą; error — błąd skryptu. */
  kind: "scored" | "manual" | "skipped" | "error";
  score: Score | null;
  reason: string;
  /** Instrukcja dla człowieka: przy `manual` cały test, przy `scored` — dodatkowe potwierdzenie. */
  manual?: string;
  evidence?: unknown;
}

/** Opóźnienie → ocena według progów z PDF (1 pkt ≤ ok, 0,5 pkt ≤ half). */
export function timingScore(delaySeconds: number | null, ok: number, half = 120): Score {
  if (delaySeconds === null) return 0;
  if (delaySeconds <= ok) return 1;
  if (delaySeconds <= half) return 0.5;
  return 0;
}

export function minScore(...scores: Score[]): Score {
  return scores.reduce<Score>((min, score) => (score < min ? score : min), 1);
}
