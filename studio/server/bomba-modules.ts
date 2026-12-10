/** Combinable Bomba mission modules: goals (A), world rules (B), triggers (W) and abilities (Z), plus the generator card. */
export const BOMBA_MODULE_CARDS = [
  {
    "id": "a1",
    "code": "A1",
    "category": "CEL",
    "name": "Polowanie na czerwone",
    "rules": "• Wygrywacie, gdy przetniecie dokładnie (liczba graczy + 1) czerwonych kabli.\n\n• Pozostałe kable nie mają znaczenia.\n\n• Nowy ruch dla każdego: zamiast zwykłego cięcia wskaż cudzy kabel i powiedz „czerwony”.\n\n• Trafiłeś: kabel przecięty.\n\n• Pomyliłeś się: przegrywacie.\n\n• W grze jest co najmniej (liczba graczy + 3) czerwonych.",
    "points": "+2",
    "option": "Łatwiej: pomyłka kosztuje 2 życia zamiast przegranej."
  },
  {
    "id": "a2",
    "code": "A2",
    "category": "CEL",
    "name": "Progresja",
    "rules": "• Wygrywacie, gdy przetniecie jedna po drugiej 6 kolejnych cyfr rosnąco (np. 4-5-6-7-8-9).\n\n• Pomyłka albo każde inne cięcie zeruje serię.\n\n• Pozostałe kable nie mają znaczenia.",
    "points": "+2",
    "option": "Łatwiej: pomyłka cofa serię tylko o jedną cyfrę, a inne cięcia jej nie przerywają."
  },
  {
    "id": "a3",
    "code": "A3",
    "category": "CEL",
    "name": "VIP",
    "rules": "• Wylosujcie VIP-a.\n\n• Wygrywacie, gdy jego tacka jest pusta.\n\n• Pozostałe tacki mogą zostać pełne.",
    "points": "−1"
  },
  {
    "id": "a4",
    "code": "A4",
    "category": "CEL",
    "name": "Rdzeń",
    "rules": "• Wylosujcie VIP-a.\n\n• Jego ostatniego kabla nie wolno przeciąć, dopóki wszystkie inne tacki nie są puste.\n\n• Wygrywacie, gdy tacka VIP-a jest pusta.\n\n• Przed startem: jeśli VIP nie ma dwóch kabli o tej samej cyfrze, wylosujcie innego.",
    "points": "+2"
  },
  {
    "id": "a5",
    "code": "A5",
    "category": "CEL",
    "name": "Pola minowe",
    "rules": "• Odkryjcie 2 cyfry: kable z tymi cyframi są zaminowane.\n\n• Kto wskaże zaminowany kabel (niezależnie od tego, co powie), tracicie 2 życia, a kabel jest odkryty i wychodzi z gry.\n\n• Wygrywacie, gdy wszystkie niezaminowane kable są przecięte.",
    "points": "+1"
  },
  {
    "id": "a6",
    "code": "A6",
    "category": "CEL",
    "name": "Kolekcjoner",
    "rules": "• Wygrywacie, gdy przetniecie co najmniej po jednej parze z 8 różnych cyfr.\n\n• Resztę możecie zostawić.",
    "points": "−1"
  },
  {
    "id": "a7",
    "code": "A7",
    "category": "CEL",
    "name": "Limit tur",
    "rules": "• Dodatek do celu.\n\n• Macie 15 tur na wygraną.\n\n• Tura to jedna czynność jednego gracza. 18 tur: +1, 15 tur: +2, 12 tur: +3.",
    "points": "+1–3",
    "option": "Pasuje do A1, A2, A3, A6.",
    "not_with": "Nie z: A0"
  },
  {
    "id": "b1",
    "code": "B1",
    "category": "ŚWIAT",
    "name": "Lustro z szumem",
    "rules": "• Odwróćcie tacki: widzisz kable innych, swoich nie.\n\n• Przecięcie: wskazujesz jeden swój kabel (miejsce na tacce) i cudzy kabel, i mówisz cyfrę.\n\n• Szum: w grze jest (11 − liczba graczy) czerwonych kabli i nie sprawdzacie, które.",
    "points": "+2",
    "not_with": "Nie z: B2"
  },
  {
    "id": "b2",
    "code": "B2",
    "category": "ŚWIAT",
    "name": "Pamięć",
    "rules": "• Każdy ma 30 sekund na zapamiętanie swojej tacki.\n\n• Potem gasimy światło (albo zasłaniamy tacki).\n\n• Tylko kapitan widzi stół i prowadzi graczy: mówi, który kabel mają wskazać.\n\n• Przy każdym cięciu wskaż też swój kabel z tą cyfrą.\n\n• Jeśli go nie masz, to dodatkowa pomyłka.",
    "points": "+3",
    "not_with": "Nie z: B1"
  },
  {
    "id": "b3",
    "code": "B3",
    "category": "ŚWIAT",
    "name": "Linia awaryjna",
    "rules": "• Raz na rundę dowolny gracz może powiedzieć jedno zdanie o swojej tacce.\n\n• Każde takie zdanie kosztuje 1 życie.",
    "points": "−1"
  },
  {
    "id": "b4",
    "code": "B4",
    "category": "ŚWIAT",
    "name": "Zamiana miejsc",
    "rules": "• Po każdym zamknięciu cyfry (przecięciu ostatniego z 4 kabli) wszyscy przesuwają swoje tacki o jedno miejsce w lewo, razem ze znacznikami.\n\n• Od teraz grasz cudzą tacką.",
    "points": "0"
  },
  {
    "id": "b5",
    "code": "B5",
    "category": "ŚWIAT",
    "name": "Fałszywy znacznik",
    "rules": "• Kapitan tajnie wręcza jednemu graczowi kartę „Kłamca”.\n\n• Na starcie kładzie on swój znacznik informacji na kablu o innej cyfrze niż ta, którą znacznik pokazuje.\n\n• Tylko on o tym wie.",
    "points": "+1"
  },
  {
    "id": "w1",
    "code": "W1",
    "category": "WYZWALACZ",
    "name": "Pusty kabel",
    "rules": "• Po rozdaniu każdy wsuwa na swoją tackę jeden pusty kabel, w dowolne miejsce.\n\n• Gdy ktoś wskaże pusty kabel (cokolwiek mówi o cyfrze): to nie jest pomyłka, kabel znika z gry, dobierz zdolność i wykonaj ją, tura się kończy.\n\n• Pusty kabel, który zostanie na tacce, nie liczy się do wygranej."
  },
  {
    "id": "w2",
    "code": "W2",
    "category": "WYZWALACZ",
    "name": "Żółte",
    "rules": "Za każdym razem, gdy przetniecie żółte kable, dobierz zdolność."
  },
  {
    "id": "w3",
    "code": "W3",
    "category": "WYZWALACZ",
    "name": "Zamknięcie cyfry",
    "rules": "Gdy przetniecie ostatni z kabli jakiejś cyfry, dobierz zdolność."
  },
  {
    "id": "w4",
    "code": "W4",
    "category": "WYZWALACZ",
    "name": "Pomyłka",
    "rules": "Po każdej pomyłce (oprócz czerwonego) dobierz zdolność."
  },
  {
    "id": "w5",
    "code": "W5",
    "category": "WYZWALACZ",
    "name": "Mieszana para",
    "rules": "• Zamiast 4 zwykłych kabli każda cyfra ma 2 zielone i 2 fioletowe.\n\n• Przecięcie pary o różnych kolorach: dobierz zdolność.\n\n• Przecięcie pary tego samego koloru: nic."
  },
  {
    "id": "w6",
    "code": "W6",
    "category": "WYZWALACZ",
    "name": "Co trzecia runda",
    "rules": "Na początku 3., 6. i 9. rundy dobierz zdolność."
  },
  {
    "id": "w7",
    "code": "W7",
    "category": "WYZWALACZ",
    "name": "Ostatnie życie",
    "rules": "Gdy zostaje wam ostatnie życie, dobierz zdolność oznaczoną (+)."
  },
  {
    "id": "z1",
    "code": "Z1",
    "category": "ZDOLNOŚĆ",
    "name": "Podgląd",
    "rules": "• Aktywujący zagląda na jeden kabel wybranego gracza.\n\n• Tylko on go widzi i nic nie mówi.",
    "points": "(+)"
  },
  {
    "id": "z2",
    "code": "Z2",
    "category": "ZDOLNOŚĆ",
    "name": "Darmowe cięcie",
    "rules": "• Aktywujący robi od razu jedno cięcie.\n\n• Pomyłka w tym cięciu nie kosztuje życia (znacznik kładzie się jak zwykle).",
    "points": "(+)"
  },
  {
    "id": "z3",
    "code": "Z3",
    "category": "ZDOLNOŚĆ",
    "name": "Bezpiecznik",
    "rules": "Odzyskajcie 1 życie.",
    "points": "(+)"
  },
  {
    "id": "z4",
    "code": "Z4",
    "category": "ZDOLNOŚĆ",
    "name": "Latarka",
    "rules": "Wybrany gracz kładzie darmowy znacznik informacji na swoim kablu.",
    "points": "(+)"
  },
  {
    "id": "z5",
    "code": "Z5",
    "category": "ZDOLNOŚĆ",
    "name": "Sonar",
    "rules": "• Aktywujący wybiera gracza.\n\n• Ten mówi liczbą, ile ma kabli o cyfrze wyższej niż 6.",
    "points": "(+)"
  },
  {
    "id": "z6",
    "code": "Z6",
    "category": "ZDOLNOŚĆ",
    "name": "Czerwony alarm",
    "rules": "Wybrany gracz mówi „tak” lub „nie”: czy ma na tacce choć jeden czerwony kabel.",
    "points": "(+)"
  },
  {
    "id": "z7",
    "code": "Z7",
    "category": "ZDOLNOŚĆ",
    "name": "Zwarcie",
    "rules": "Tracicie 1 życie.",
    "points": "(−)"
  },
  {
    "id": "z8",
    "code": "Z8",
    "category": "ZDOLNOŚĆ",
    "name": "Przemieszanie",
    "rules": "Wskazany gracz zamienia miejscami dwa sąsiednie kable na swojej tacce (z wyjątkiem kabli ze znacznikiem), nie mówiąc którym.",
    "points": "(−)"
  },
  {
    "id": "z9",
    "code": "Z9",
    "category": "ZDOLNOŚĆ",
    "name": "Stoper",
    "rules": "• Następna tura trwa maksymalnie 10 sekund.\n\n• Jeśli gracz nie zdąży, tracicie życie.",
    "points": "(−)"
  },
  {
    "id": "z10",
    "code": "Z10",
    "category": "ZDOLNOŚĆ",
    "name": "Cisza",
    "rules": "• Do końca rundy nikt nie może wskazywać kabli gracza po lewej od aktywującego.\n\n• Kto nie ma legalnego ruchu, pomija turę.",
    "points": "(−)"
  },
  {
    "id": "z11",
    "code": "Z11",
    "category": "ZDOLNOŚĆ",
    "name": "Wymiana tacek",
    "rules": "Aktywujący i wskazany przez niego gracz zamieniają się tackami (ze znacznikami).",
    "points": "(±)"
  },
  {
    "id": "z12",
    "code": "Z12",
    "category": "ZDOLNOŚĆ",
    "name": "Kolejny pusty",
    "rules": "Aktywujący wsuwa pusty kabel na dowolne miejsce tacki wybranego gracza.",
    "points": "(−)"
  },
  {
    "id": "generator",
    "code": "GEN",
    "category": "GENERATOR",
    "name": "Generator misji",
    "rules": "• **Cel (A):** dobierz 1 kartę A. Zawsze jest obowiązkowa.\n\n• **Świat (B):** dołóż 0–1 kartę B.\n\n• **Wyzwalacz (W):** dołóż 0–1 kartę W. Zdolności, które uruchamia, dobierasz z talii Z.\n\n• **Trudność:** zsumuj punkty wszystkich dobranych kart. Im wyższa suma, tym trudniejsza misja.\n\n• Karty z dopiskiem „Nie z:” się wykluczają.",
    "option": "Łatwiej: zacznij od samego celu A, bez B i W."
  }
] as const;
