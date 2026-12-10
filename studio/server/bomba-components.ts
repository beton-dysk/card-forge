/** Original printable versions of the components already supported by Wire Co-op. */
import { BOMBA_MODULE_CARDS } from './bomba-modules.ts';

const helperText = '**Podwójny wykrywacz · raz w grze**\n\nWskaż dwa zakryte kable na jednym cudzym stojaku i jeden swój. Przetnij pasującą parę (pierwszą, jeśli pasują oba). Przy pudle rozlicz błąd dla pierwszego wskazanego celu.';

const title = { id: 'title', label: 'Nazwa', kind: 'text', required: true };
const art = { id: 'art', label: 'Ilustracja', kind: 'art', required: true };
const text = { id: 'text', label: 'Tekst na karcie', kind: 'richtext', required: true };
const number = (id: string, label: string, range: [number, number], required = true) => ({ id, label, kind: 'number', range, required });

export const BOMBA_COMPONENTS = [
  {
    id: 'helpers',
    name: 'Pomocnicy',
    design: 'wire-coop-helper',
    back: 'wire-coop-helper-back',
    fields: [title, { id: 'label', label: 'Podpis nad nazwą', kind: 'text', required: false }, art, text],
    cards: [
      ['helper-bury', 'Bury tropiciel'],
      ['helper-jamnik', 'Jamnik saper'],
      ['helper-owczarek', 'Owczarek kapitan'],
      ['helper-kundel', 'Kundel z warsztatu'],
      ['helper-szczeniak', 'Szczeniak na stażu'],
    ].map(([id, name]) => ({ id: id!, title: name!, label: 'Pies pomocnik:', art: 'art/helper-dog-placeholder.svg', text: helperText })),
  },
  {
    id: 'equipment',
    name: 'Sprzęt',
    design: 'wire-coop-equipment',
    fields: [number('number', 'Numer karty', [1, 999]), title, art, text, number('uses', 'Użycia', [1, 99]), number('unlock', 'Odblokowanie: para kabli o numerze', [1, 12], false)],
    cards: [
      { id: 'example-parity-probe', number: 1, title: 'Test parzystości', uses: 2, unlock: 1, text: 'Wskaż cudzy zakryty kabel. Wszyscy dowiadują się, czy jego numer jest parzysty, czy nieparzysty.' },
      { id: 'example-twin-guess', number: 2, title: 'Podwójne wskazanie', uses: 1, unlock: 2, text: 'Przy strzale wskaż dwa swoje kable o różnych wartościach. Jeśli trafisz, przetnij cel i swój pasujący kabel.' },
      { id: 'example-safety-fuse', number: 3, title: 'Bezpiecznik', uses: 1, unlock: 3, text: 'Bezpiecznik pochłania najbliższy błąd. Licznik błędów nie przesuwa się, ale pozostałe skutki pomyłki nadal obowiązują.' },
      { id: 'example-spyglass', number: 4, title: 'Zerknięcie', uses: 2, text: 'Podejrzyj jeden zakryty kabel innego gracza. Tylko Ty widzisz jego wartość.' },
    ].map((card) => ({ ...card, art: `art/${card.id}.svg` })),
  },
] as const;

/** Earlier seed versions of component decks. A deck whose cards all match one of these is untouched and may be refreshed. */
export const BOMBA_LEGACY_SEEDS: Record<string, Record<string, unknown>[][]> = {
  helpers: [[
    ['helper-sapper', 'Saper rezerwowy'],
    ['helper-dispatcher', 'Dyspozytor nocnej zmiany'],
    ['helper-electrician', 'Elektryk z warsztatu'],
    ['helper-inspector', 'Inspektor linii'],
    ['helper-apprentice', 'Uczeń rozdzielni'],
  ].map(([id, name]) => ({ id, title: name, art: `art/${id}.svg`, text: helperText }))],
};

export const BOMBA_PRINT_AIDS = [
  {
    id: 'hazard-wires',
    name: 'Kable czerwone · niebezpieczne',
    kind: 'cards',
    design: 'wire-coop-hazard-wire',
    bind: { label: 'label' },
    fields: [
      { id: 'position', label: 'Pozycja sortowania', kind: 'number', required: true, range: [1, 12] },
      { id: 'label', label: 'Numer na kablu', kind: 'text', required: true },
    ],
    cards: Array.from({ length: 11 }, (_, index) => {
      const position = index + 1.5;
      return { id: `hazard-${String(position).replace('.', '-')}`, position, label: String(position), count: 1 };
    }),
  },
  {
    id: 'neutral-wires',
    name: 'Kable żółte · neutralne',
    kind: 'cards',
    design: 'wire-coop-neutral-wire',
    bind: { label: 'label' },
    fields: [
      { id: 'position', label: 'Pozycja sortowania', kind: 'number', required: true, range: [1, 12] },
      { id: 'label', label: 'Numer na kablu', kind: 'text', required: true },
    ],
    cards: Array.from({ length: 11 }, (_, index) => {
      const position = index + 1.25;
      return { id: `neutral-${String(position).replace('.', '-')}`, position, label: String(position), count: 2 };
    }),
  },
  {
    id: 'mission-modules',
    name: 'Moduły misji',
    kind: 'cards',
    design: 'wire-coop-module',
    fields: [
      { id: 'code', label: 'Kod (np. A2)', kind: 'text', required: true },
      { id: 'category', label: 'Kategoria (CEL, ŚWIAT, WYZWALACZ, ZDOLNOŚĆ, GENERATOR)', kind: 'text', required: true },
      { id: 'name', label: 'Nazwa', kind: 'text', required: true },
      { id: 'points', label: 'Punkty trudności', kind: 'text' },
      { id: 'rules', label: 'Zasady', kind: 'richtext', required: true },
      { id: 'option', label: 'Wariant „Łatwiej:”', kind: 'richtext' },
      { id: 'not_with', label: 'Nie z:', kind: 'text' },
    ],
    cards: BOMBA_MODULE_CARDS,
  },
  {
    id: 'cut-track',
    name: 'Pasek przeciętych kabli',
    kind: 'board',
    design: 'wire-coop-cut-track',
    fields: [{ id: 'title', label: 'Nazwa paska', kind: 'text', required: true }],
    cards: [{ id: 'cut-track', title: 'Postęp cięcia' }],
  },
  {
    id: 'failure-track',
    name: 'Pasek błędów',
    kind: 'board',
    design: 'wire-coop-failure-track',
    fields: [{ id: 'title', label: 'Nazwa paska', kind: 'text', required: true }],
    cards: [{ id: 'failure-track', title: 'Limit błędów' }],
  },
  {
    id: 'wire-stands',
    name: 'Paski stojaków',
    kind: 'board',
    design: 'wire-coop-wire-stand',
    fields: [
      { id: 'number', label: 'Numer stojaka', kind: 'number', required: true, range: [1, 5] },
      { id: 'label', label: 'Podpis', kind: 'text', required: true },
    ],
    cards: Array.from({ length: 5 }, (_, index) => ({
      id: `stand-${index + 1}`,
      number: index + 1,
      label: `STOJAK ${index + 1} · UKŁADAJ ROSNĄCO`,
    })),
  },
] as const;
