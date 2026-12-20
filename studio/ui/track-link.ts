/**
 * The two-way link between the flight track game („Tor lotu”) and the community track generator
 * (docs/studio.md, "Flight tracks"): paste a generator link to create or change cards, open a
 * card's track in the generator, copy one link with every track of the game. Cards are saved
 * through the games API, which captures the pictures (studio/server/tracks-starter.ts).
 */
import { parseGeneratorLink, toGeneratorLink } from '../../src/tracks/link.ts';
import { splitLink, type TrackSet } from '../../src/tracks/model.ts';
import { api, ApiError } from './api.ts';
import { button, cardsLabel, errorText, h } from './dom.ts';

const GAME = 'tor-lotu';

/** Element id -> the kind of track its cards hold. */
const KINDS = { podejscie: 'approach', wysokosc: 'altitude' } as const;
type TrackType = keyof typeof KINDS;
const TYPES = Object.keys(KINDS) as TrackType[];
const KIND_LABELS: Record<TrackType, string> = { podejscie: 'podejście', wysokosc: 'wysokość' };

export const isTrackElement = (game: string, type: string): boolean => game === GAME && Object.hasOwn(KINDS, type);

export interface TrackCard {
  id: string;
  values: Record<string, unknown>;
}

export type TrackCards = Record<TrackType, TrackCard[]>;

export interface TrackChange {
  typeId: TrackType;
  code: string;
  name?: string;
  /** A generator link with this single track: the card's new value. */
  link: string;
  action: 'create' | 'update' | 'same';
  /** The card that is updated or already holds the track. */
  card?: string;
}

const linkOf = (card: TrackCard): string => (typeof card.values.link === 'string' ? card.values.link.trim() : '');

/** A card's track of its element's kind; null without a readable link. */
function trackOf(typeId: TrackType, card: TrackCard): { set: TrackSet; code: string } | null {
  const link = linkOf(card);
  if (!link) return null;
  try {
    const set = splitLink(parseGeneratorLink(link)).find((part) => part[KINDS[typeId]].length);
    return set ? { set, code: set[KINDS[typeId]][0]!.code } : null;
  } catch {
    return null;
  }
}

/**
 * What pasting a link does: a track updates the card of its element with the same code (every
 * card takes at most one track), otherwise it becomes a new card. Other cards stay as they are.
 * Throws `TrackError` for an unreadable link.
 */
export function planPaste(text: string, cards: TrackCards): TrackChange[] {
  const taken = new Set<TrackCard>();
  const incoming = splitLink(parseGeneratorLink(text)).map((set) => {
    const typeId: TrackType = set.approach.length ? 'podejscie' : 'wysokosc';
    const track = set[KINDS[typeId]][0]!;
    const change: TrackChange = { typeId, code: track.code, ...('name' in track ? { name: track.name } : {}), link: toGeneratorLink(set), action: 'create' };
    return change;
  });
  // Identical cards first, so a repeated code does not shift onto its neighbour.
  for (const change of incoming) {
    const card = cards[change.typeId].find((c) => {
      const old = trackOf(change.typeId, c);
      return !taken.has(c) && old !== null && toGeneratorLink(old.set) === change.link;
    });
    if (!card) continue;
    taken.add(card);
    change.card = card.id;
    change.action = card.values.graphic ? 'same' : 'update';
  }
  for (const change of incoming) {
    if (change.card !== undefined) continue;
    const card = cards[change.typeId].find((c) => !taken.has(c) && (trackOf(change.typeId, c)?.code ?? c.values.code) === change.code);
    if (!card) continue;
    taken.add(card);
    change.card = card.id;
    change.action = 'update';
  }
  return incoming;
}

/** One link with the tracks of every card; `skipped`: cards without a readable link. */
export function gameLink(cards: TrackCards): { link: string | null; count: number; skipped: string[] } {
  const all: TrackSet = { approach: [], altitude: [] };
  const skipped: string[] = [];
  for (const typeId of TYPES) {
    for (const card of cards[typeId]) {
      const track = trackOf(typeId, card);
      if (!track) {
        skipped.push(card.id);
        continue;
      }
      all.approach.push(...track.set.approach);
      all.altitude.push(...track.set.altitude);
    }
  }
  const count = all.approach.length + all.altitude.length;
  return { link: count ? toGeneratorLink(all) : null, count, skipped };
}

/**
 * The page which shows a card's track in the generator. A web link is opened as the user gave it
 * (it may point at a self-hosted generator); a bare hash or JSON goes to the hosted one.
 * Throws `TrackError` for an unreadable link.
 */
export function editUrl(link: string): string {
  const set = parseGeneratorLink(link);
  return /^https?:\/\//i.test(link.trim()) ? link.trim() : toGeneratorLink(set);
}

const describe = (change: TrackChange): string => {
  const track = `${change.code || '(bez kodu)'}${change.name ? ` · ${change.name}` : ''} (${KIND_LABELS[change.typeId]})`;
  if (change.action === 'create') return `${track}: nowa karta`;
  if (change.action === 'update') return `${track}: zmiana karty „${change.card}”`;
  return `${track}: bez zmian (karta „${change.card}”)`;
};

const reason = (err: unknown): string => [errorText(err), ...(err instanceof ApiError ? err.details : [])].join(' ');

async function loadCards(): Promise<TrackCards> {
  const [podejscie, wysokosc] = await Promise.all(TYPES.map(async (typeId) => (await api.cards(GAME, typeId)).cards));
  return { podejscie: podejscie!, wysokosc: wysokosc! };
}

export interface TrackPanelOptions {
  /** Saves the sheet's pending changes; false: something was refused. */
  save: () => Promise<boolean>;
  /** Shows the view again after cards changed. */
  reload: () => void;
  status: (message: string, kind?: 'ok' | 'error' | 'info') => void;
}

export interface TrackPanel {
  /** Paste a link, copy the link of the whole game. */
  board: HTMLElement;
  /** Actions of the selected card. */
  card: HTMLElement;
  /** The card selected in the sheet (undefined: none). */
  show: (card: (() => TrackCard & { type: string }) | undefined) => void;
}

export function trackPanel(options: TrackPanelOptions): TrackPanel {
  const { save, reload, status } = options;

  /* ------------------------------------------------------------ paste */

  const input = h('textarea', { rows: 3, ariaLabel: 'Wklej link z generatora', placeholder: 'https://skyteam.fly.dev/#… (jeden lub wiele torów) albo dane JSON' });
  const report = h('div', { class: 'small', role: 'status' });
  input.addEventListener('input', () => report.replaceChildren());

  const apply = async (text: string): Promise<void> => {
    if (!(await save())) return;
    const changes = planPaste(text, await loadCards()).filter((change) => change.action !== 'same');
    const failed: string[] = [];
    for (const [i, change] of changes.entries()) {
      status(`Pobieranie grafiki toru ${change.code} (${i + 1} z ${changes.length})…`, 'ok');
      try {
        if (change.action === 'create') await api.addCard(GAME, change.typeId, { values: { link: change.link } });
        else await api.updateCard(GAME, change.typeId, change.card!, { values: { link: change.link } });
      } catch (err) {
        failed.push(`${change.code} (${KIND_LABELS[change.typeId]}): ${reason(err)}`);
      }
    }
    if (failed.length) status(`Nie zapisano: ${failed.join('; ')}`, 'error');
    else status(`Zapisano tory z linku: ${cardsLabel(changes.length)}.`, 'ok');
    if (failed.length < changes.length) reload();
  };

  const preview = button('Podgląd zmian', async () => {
    const text = input.value;
    try {
      if (!(await save())) return;
      const changes = planPaste(text, await loadCards());
      const writes = changes.some((change) => change.action !== 'same');
      report.replaceChildren(
        h('ul', { class: 'track-changes' }, ...changes.map((change) => h('li', {}, describe(change)))),
        writes ? button('Zastosuj i pobierz grafiki', () => apply(text).catch((err) => status(reason(err), 'error')), { class: 'primary' }) : h('p', { class: 'muted' }, 'Wszystkie tory z linku są już w grze.'),
        h('p', { class: 'muted' }, 'Pozostałe karty zostają bez zmian.'),
      );
    } catch (err) {
      report.replaceChildren(h('p', { class: 'error' }, reason(err)));
    }
  });

  /* ------------------------------------------------------------ whole game */

  const whole = h('div', { class: 'small' });
  const copy = button('Kopiuj link całej gry', async () => {
    try {
      if (!(await save())) return;
      const { link, count, skipped } = gameLink(await loadCards());
      if (!link) return whole.replaceChildren(h('p', { class: 'warn' }, 'Żadna karta nie ma linku do generatora.'));
      const copied = await navigator.clipboard.writeText(link).then(
        () => true,
        () => false,
      );
      const field = h('input', { type: 'text', readOnly: true, value: link, ariaLabel: 'Link całej gry' });
      whole.replaceChildren(
        h('p', { class: copied ? 'ok' : 'warn' }, `${copied ? 'Skopiowano link' : 'Skopiuj link poniżej'} (torów: ${count}).`),
        field,
        ...(skipped.length ? [h('p', { class: 'warn' }, `Pominięte karty bez poprawnego linku: ${skipped.join(', ')}.`)] : []),
      );
      if (!copied) field.select();
    } catch (err) {
      whole.replaceChildren(h('p', { class: 'error' }, reason(err)));
    }
  });

  const board = h(
    'section',
    { class: 'track-board' },
    h('h2', {}, 'Generator torów'),
    h('p', { class: 'muted small' }, 'Tory rysuje i edytuje generator. Wklej tu link z generatora, aby dodać lub zmienić karty (ten sam kod i rodzaj toru zmienia istniejącą kartę).'),
    input,
    h('div', { class: 'controls' }, preview, copy),
    report,
    whole,
  );

  /* ------------------------------------------------------------ selected card */

  let selected: (() => TrackCard & { type: string }) | undefined;
  const title = h('h2', {});
  const next = h('input', { type: 'text', ariaLabel: 'Wklej nowy link', placeholder: 'Wklej nowy link' });

  const edit = button('Edytuj w generatorze', () => {
    const current = selected?.();
    const link = current ? linkOf(current) : '';
    if (!link) return status('Ta karta nie ma jeszcze linku do generatora.', 'error');
    try {
      window.open(editUrl(link), '_blank', 'noopener,noreferrer');
    } catch (err) {
      status(reason(err), 'error');
    }
  });

  const replace = button('Zmień tor', async () => {
    const link = next.value.trim();
    if (!link || !selected) return;
    if (!(await save())) return;
    const current = selected();
    status('Pobieranie grafiki toru z generatora…', 'ok');
    try {
      // The server refuses a link which does not hold exactly one track of the element's kind.
      await api.updateCard(GAME, current.type, current.id, { values: { link } });
      status(`Zapisano tor karty „${current.id}”.`, 'ok');
      reload();
    } catch (err) {
      status(reason(err), 'error');
    }
  });

  const card = h(
    'section',
    { class: 'track-card' },
    title,
    edit,
    h('p', { class: 'muted small' }, 'Po edycji skopiuj link z generatora i wklej go tutaj.'),
    next,
    replace,
  );

  return {
    board,
    card,
    show: (current) => {
      selected = current;
      next.value = '';
      card.hidden = !current;
      title.textContent = current ? `Tor karty „${current().id}”` : '';
    },
  };
}
