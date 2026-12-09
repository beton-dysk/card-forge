/** Original printable versions of the components already supported by Wire Co-op. */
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
    fields: [title, art, text],
    cards: [
      ['helper-sapper', 'Saper rezerwowy'],
      ['helper-dispatcher', 'Dyspozytor nocnej zmiany'],
      ['helper-electrician', 'Elektryk z warsztatu'],
      ['helper-inspector', 'Inspektor linii'],
      ['helper-apprentice', 'Uczeń rozdzielni'],
    ].map(([id, name]) => ({ id: id!, title: name!, art: `art/${id}.svg`, text: helperText })),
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
