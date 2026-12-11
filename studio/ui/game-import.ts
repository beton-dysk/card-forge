/**
 * Game bundles in the studio UI (docs/studio.md, "Game bundle"):
 *
 * - „Importuj grę” on the Gry page: pick a bundle file, see what it changes (a new game, or for
 *   an existing one the elements and cards added, changed and removed), then „Zastosuj”;
 * - „Dane dla silnika” in the game's Eksport tab: download the bundle and its JSON Schema of
 *   the ticked sets.
 *
 * importSummaryLines is pure (tests/studio-game-bundle.test.ts).
 */
import { api, ApiError, type ImportSummary } from './api.ts';
import { button, errorText, h, plural } from './dom.ts';
import { gameHash } from './routes.ts';

const STATUS: Record<ImportSummary['elements'][number]['status'], string> = { added: 'nowy', changed: 'zmieniony', removed: 'usunięty', unchanged: 'bez zmian' };

/** The summary of an import as lines of Polish text. */
export function importSummaryLines(s: ImportSummary): string[] {
  const lines: string[] = [];
  lines.push(s.exists ? `Gra „${s.name}” (${s.id}) już jest w studiu: pakiet ją zmieni.` : `Nowa gra „${s.name}” (${s.id}).`);
  if (s.exists) lines.push(s.game.length ? `Zmiany w grze: ${s.game.join(', ')}.` : 'Nazwa, słowniki, efekty, style i dodatki bez zmian.');
  const e = s.totals.elements;
  const parts = [
    e.added ? `${e.added} ${e.added === 1 ? 'nowy' : 'nowe'}` : '',
    e.changed ? `${e.changed} ${e.changed === 1 ? 'zmieniony' : 'zmienione'}` : '',
    e.removed ? `${e.removed} ${e.removed === 1 ? 'usunięty' : 'usunięte'}` : '',
    e.unchanged ? `${e.unchanged} bez zmian` : '',
  ].filter(Boolean);
  lines.push(`Elementy: ${parts.join(', ') || 'brak'}.`);
  const c = s.totals.cards;
  lines.push(`Karty: ${c.added} nowe, ${c.changed} zmienione, ${c.removed} usunięte, ${c.unchanged} bez zmian.`);
  return lines;
}

/** One line per element: its status and its card changes. */
function elementLine(e: ImportSummary['elements'][number]): string {
  const changes = [
    e.cards.added.length ? `nowe: ${e.cards.added.join(', ')}` : '',
    e.cards.changed.length ? `zmienione: ${e.cards.changed.join(', ')}` : '',
    e.cards.removed.length ? `usunięte: ${e.cards.removed.join(', ')}` : '',
  ].filter(Boolean);
  return `${e.name} (${e.id}): ${STATUS[e.status]}${changes.length ? `; karty ${changes.join('; ')}` : ''}${e.status !== 'removed' && !e.design ? '; bez wyglądu' : ''}`;
}

const details = (err: unknown) => (err instanceof ApiError && err.details.length ? err.details : []);

/** „Importuj grę”: a file picker, the summary of the picked bundle and „Zastosuj”. */
export function importGameSection(): HTMLElement {
  const file = h('input', { type: 'file', accept: '.json,application/json' });
  const out = h('div', { class: 'import-result' });
  let bundle: unknown = null;

  const fail = (message: string, list: string[] = []) => {
    out.replaceChildren(h('p', { class: 'error' }, message), list.length ? h('ul', { class: 'error small' }, ...list.map((p) => h('li', {}, p))) : '');
  };

  const show = (s: ImportSummary) => {
    const apply = button(
      s.exists ? 'Zastosuj zmiany' : 'Utwórz grę',
      async () => {
        try {
          const r = await api.importGame({ bundle, apply: true });
          location.hash = gameHash(r.summary.id);
        } catch (err) {
          fail(errorText(err), details(err));
        }
      },
      { class: 'primary' },
    );
    const cancel = button('Anuluj', () => {
      bundle = null;
      file.value = '';
      out.replaceChildren();
    });
    out.replaceChildren(
      ...importSummaryLines(s).map((l) => h('p', {}, l)),
      s.elements.length ? h('ul', { class: 'small' }, ...s.elements.map((e) => h('li', {}, elementLine(e)))) : '',
      s.warnings.length ? h('details', {}, h('summary', {}, plural(s.warnings.length, 'uwaga', 'uwagi', 'uwag')), h('ul', { class: 'muted small' }, ...s.warnings.map((w) => h('li', {}, w)))) : '',
      h('p', { class: 'muted small' }, 'Wygląd elementów zostaje bez zmian; nowe elementy nie mają jeszcze wyglądu. „Cofnij ostatnią zmianę” cofa cały import.'),
      h('div', { class: 'controls' }, apply, cancel),
    );
  };

  file.addEventListener('change', async () => {
    const picked = file.files?.[0];
    if (!picked) return;
    out.replaceChildren(h('p', { class: 'muted' }, 'Sprawdzanie pakietu…'));
    try {
      bundle = JSON.parse(await picked.text()) as unknown;
    } catch {
      fail(`Plik „${picked.name}” nie jest poprawnym JSON-em.`);
      return;
    }
    try {
      show((await api.importGame({ bundle })).summary);
    } catch (err) {
      fail(errorText(err), details(err));
    }
  });

  return h(
    'section',
    { class: 'new-item import-game' },
    h('h2', {}, 'Importuj grę'),
    h('p', { class: 'muted small' }, 'Pakiet gry (JSON, format card-forge-game/1) z silnika gry albo z „Dane dla silnika”. Przed zapisem zobaczysz, co się zmieni.'),
    h('label', {}, 'Plik pakietu ', file),
    out,
  );
}

/** Saves text as a file in the browser. */
function download(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** „Dane dla silnika”: the bundle and its schema of the ticked sets (`sets()` is read on click). */
export function engineDataSection(gameId: string, sets: () => Set<string>, isPrivate: boolean): HTMLElement {
  const message = h('p', { class: 'muted small', role: 'status' });
  const chosen = () => [...sets()];
  const get = async (what: 'bundle' | 'schema') => {
    message.textContent = '';
    if (!chosen().length) {
      message.textContent = 'Zaznacz co najmniej jeden zestaw.';
      return;
    }
    try {
      const text = what === 'bundle' ? await api.gameBundle(gameId, chosen()) : await api.gameSchema(gameId, chosen());
      download(text, `${gameId}.${what}.json`);
    } catch (err) {
      message.textContent = errorText(err);
    }
  };
  return h(
    'section',
    { class: 'export-section' },
    h('h2', {}, 'Dane dla silnika'),
    h(
      'p',
      { class: 'muted small' },
      'Pakiet gry (card-forge-game/1): słowniki, efekty, elementy z polami i karty zaznaczonych zestawów, bez wyglądu. Schemat JSON opisuje pakiet tej gry. Ten sam plik wraca przez „Importuj grę”.',
    ),
    h('div', { class: 'controls' }, button('Pobierz pakiet gry', () => get('bundle'), { class: 'primary' }), button('Pobierz schemat JSON', () => get('schema'))),
    isPrivate
      ? null
      : h('p', { class: 'muted small' }, 'Po publikacji silnik pobiera je bez hasła: ', h('code', {}, `/published/games/${gameId}/bundle.json`), ' i ', h('code', {}, `/published/games/${gameId}/schema.json`), ' (gra podstawowa i dodatki, bez pracowni).'),
    message,
  );
}
