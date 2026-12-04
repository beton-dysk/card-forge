/**
 * Templates (`#/templates`) and the template editor (`#/template/<id>`): template.yaml in a
 * textarea, validated on every change with parseYamlWith + TemplateSchema and then loaded
 * (images, icons, fonts), with a debug preview and the reference-opacity slider.
 */
import { parseDocument } from 'yaml';
import { templateFields } from '../../src/fields.ts';
import { Library } from '../../src/library.ts';
import { loadDeck, loadTemplate, type LoadedDeck } from '../../src/loader.ts';
import { TemplateSchema, type CardData } from '../../src/schema.ts';
import type { RenderMode } from '../../src/units.ts';
import { parseYamlWith } from '../../src/yaml.ts';
import { api } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { ID_RE, sampleCard } from './deck-doc.ts';
import { button, debounce, errorText, h } from './dom.ts';
import { loadStudioLibrary, type Source, type StudioLibrary } from './library.ts';
import type { ViewContext } from './view.ts';

const SOURCE_LABEL: Record<Source, string> = { public: 'Wbudowane', published: 'Opublikowane', studio: 'Studio' };

/** A <select> of every template, grouped by where it comes from. */
export function templateSelect(lib: StudioLibrary, selected?: string): HTMLSelectElement {
  const select = h('select', {});
  for (const source of ['studio', 'published', 'public'] as const) {
    const ids = lib.library.templateIds().filter((t) => lib.sourceOf('templates', t) === source);
    if (!ids.length) continue;
    const group = h('optgroup', { label: SOURCE_LABEL[source] });
    for (const t of ids) group.append(h('option', { value: t, textContent: t }));
    select.append(group);
  }
  if (selected && lib.library.templateIds().includes(selected)) select.value = selected;
  return select;
}

const SKELETON = (id: string) => `# Nowy szablon (docs/authoring.md). Wymiary w mm, rozmiary czcionek w pt.
name: ${id}
size: { width: 63, height: 88 }
bleed: 3

fonts:
  - { family: Oswald, weight: 600 }
  - { family: Source Sans 3, weight: 400 }

styles:
  title: { font: Oswald, weight: 600, size: 11, lineHeight: 1.05, color: "#22252a" }
  rules: { font: Source Sans 3, weight: 400, size: 8, lineHeight: 1.2, color: "#22252a" }

layers:
  - { id: title, type: text, field: name, style: title, box: [5, 5, 53, 10], valign: middle, maxLines: 1 }
  - { id: rules, type: richtext, field: text, style: rules, box: [5, 50, 53, 30] }
`;

export async function templatesView(ctx: ViewContext): Promise<HTMLElement> {
  const lib = await loadStudioLibrary();
  const ours = lib.library.templateIds().filter((t) => lib.sourceOf('templates', t) === 'studio');
  const list = h('ul', { class: 'decks' });
  for (const t of ours) {
    list.append(
      h(
        'li',
        {},
        h(
          'a',
          { href: `#/template/${encodeURIComponent(t)}` },
          h('span', { class: 'deck-name' }, t, lib.published.has(`templates/${t}/template.yaml`) && h('span', { class: 'badge' }, 'opublikowany')),
          h('span', { class: 'deck-meta' }, `${lib.library.paths(`templates/${t}/`).length} plików`),
        ),
      ),
    );
  }

  const idInput = h('input', { type: 'text', placeholder: 'np. moja-ramka', autocomplete: 'off', spellcheck: false });
  const from = templateSelect(lib);
  from.prepend(h('option', { value: '', textContent: '(pusty szkielet)' }));
  from.value = '';
  const message = h('p', { class: 'muted' });
  const create = button('Utwórz szablon', async () => {
    const id = idInput.value.trim();
    if (!ID_RE.test(id)) return void (message.textContent = 'Id musi zaczynać się literą (litery, cyfry, _ lub -).');
    if (lib.library.templateIds().includes(id)) return void (message.textContent = 'Szablon o tym id już istnieje.');
    try {
      if (!from.value) await api.write(`templates/${id}/template.yaml`, SKELETON(id));
      else {
        const prefix = `templates/${from.value}/`;
        for (const path of lib.library.paths(prefix)) {
          const target = `templates/${id}/${path.slice(prefix.length)}`;
          const f = lib.library.file(path)!;
          if (f.text !== undefined) await api.write(target, await lib.library.text(path));
          else await api.write(target, await (await fetch(lib.library.url(path))).blob());
        }
      }
      location.hash = `#/template/${encodeURIComponent(id)}`;
    } catch (err) {
      message.textContent = errorText(err);
    }
  });

  return h(
    'main',
    { class: 'page with-assistant' },
    h(
      'div',
      {},
      h('h1', {}, 'Szablony studia'),
      h('p', { class: 'lead' }, 'Szablony z przestrzeni roboczej. Wbudowane i opublikowane szablony można skopiować.'),
      ours.length ? list : h('p', {}, 'Brak szablonów w studiu.'),
      h(
        'form',
        { class: 'new-item', onsubmit: (e: Event) => e.preventDefault() },
        h('h2', {}, 'Nowy szablon'),
        h('label', {}, 'Id ', idInput),
        h('label', {}, 'Kopiuj z ', from),
        create,
        message,
      ),
    ),
    assistantPanel({ view: 'templates', refresh: ctx.rerender }),
  );
}

interface Sample {
  label: string;
  card: CardData;
  deck?: LoadedDeck;
}

export async function templateView(id: string, ctx: ViewContext): Promise<HTMLElement> {
  const lib = await loadStudioLibrary();
  const file = `templates/${id}/template.yaml`;
  if (lib.sourceOf('templates', id) !== 'studio') {
    return h('main', { class: 'page' }, h('p', { class: 'error' }, `Szablon „${id}” nie należy do studia.`), h('p', {}, h('a', { href: '#/templates' }, '← Szablony')));
  }
  let saved = await lib.library.text(file);
  const area = h('textarea', { class: 'yaml-editor', value: saved, spellcheck: false, rows: 30 });
  ctx.setDirty(() => area.value !== saved);

  // Sample cards: cards of studio decks that use this template, else a generated card.
  const samples: Sample[] = [];
  for (const d of lib.library.deckIds()) {
    if (lib.sourceOf('decks', d) !== 'studio') continue;
    try {
      const deck = await loadDeck(lib.library, d);
      if (deck.template !== id) continue;
      for (const c of deck.cards) samples.push({ label: `${d} / ${c.id}`, card: c, deck });
    } catch {
      // Broken decks are shown in the deck editor.
    }
  }
  const sampleSelect = h('select', {});
  sampleSelect.append(h('option', { value: '-1', textContent: 'Karta przykładowa' }));
  samples.forEach((s, i) => sampleSelect.append(h('option', { value: String(i), textContent: s.label })));
  if (samples.length) sampleSelect.value = '0';

  const preview = document.createElement('cf-card');
  preview.lang = 'pl';
  let mode: RenderMode = 'debug';
  preview.mode = mode;
  const errors = h('div', { class: 'deck-errors' });
  const opacity = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: '0.5' });
  opacity.addEventListener('input', () => (preview.referenceOpacity = Number(opacity.value)));
  const opacityLabel = h('label', {}, 'Wzorzec ', opacity);

  let run = 0;
  const validate = async () => {
    const mine = ++run;
    const text = area.value;
    try {
      const def = parseYamlWith(file, text, TemplateSchema);
      const tmp = new Library(
        lib.library.paths().map((p) => lib.library.file(p)!),
        lib.library.fontFaces,
      );
      tmp.add([{ path: file, origin: 'private', text }]);
      const template = await loadTemplate(tmp, id);
      if (mine !== run) return;
      const chosen = samples[Number(sampleSelect.value)];
      const card =
        chosen?.card ??
        sampleCard(templateFields(template.layers, def.varsBy), [...template.icons.keys()].sort(), def.varsBy, 'przyklad');
      preview.template = template;
      preview.resolveAsset = chosen?.deck?.resolveAsset;
      preview.card = card;
      opacityLabel.hidden = !template.reference || mode !== 'debug';
      if (template.reference && !opacity.dataset.touched) opacity.value = String(template.reference.opacity);
      preview.referenceOpacity = Number(opacity.value);
      errors.replaceChildren(
        ...(template.warnings.length ? [h('ul', { class: 'warn' }, ...template.warnings.map((w) => h('li', {}, w)))] : []),
        h('p', { class: 'ok' }, 'Szablon jest poprawny.'),
      );
    } catch (err) {
      if (mine !== run) return;
      errors.replaceChildren(h('pre', { class: 'error' }, errorText(err)));
    }
  };
  opacity.addEventListener('input', () => (opacity.dataset.touched = '1'));
  area.addEventListener('input', debounce(() => void validate(), 250));
  sampleSelect.addEventListener('change', () => void validate());

  const modeToggle = h('div', { class: 'toggle', role: 'group', ariaLabel: 'Tryb' });
  for (const m of [
    { mode: 'debug' as const, label: 'Debug' },
    { mode: 'trim' as const, label: 'Przycięcie' },
  ]) {
    const b = h('button', { type: 'button', textContent: m.label });
    b.setAttribute('aria-pressed', String(m.mode === mode));
    b.addEventListener('click', () => {
      mode = m.mode;
      preview.mode = mode;
      for (const other of modeToggle.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === b));
      void validate();
    });
    modeToggle.append(b);
  }

  const save = button(
    'Zapisz',
    async () => {
      try {
        await api.write(file, area.value);
        saved = area.value;
        ctx.status(`Zapisano ${file}.`, 'ok');
      } catch (err) {
        ctx.status(`Nie zapisano: ${errorText(err)}`, 'error');
      }
    },
    { class: 'primary' },
  );

  // Reference picture: stored as templates/<id>/reference.<ext> (private, never published).
  const refInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/svg+xml' });
  refInput.addEventListener('change', async () => {
    const f = refInput.files?.[0];
    if (!f) return;
    const ext = (/\.[a-z0-9]+$/i.exec(f.name)?.[0] ?? '.png').toLowerCase();
    const path = `templates/${id}/reference${ext}`;
    try {
      await api.write(path, f);
      lib.addStudioFile(path);
      const doc = parseDocument(area.value);
      doc.set('reference', doc.createNode({ src: `reference${ext}`, opacity: Number(opacity.value) }, { flow: true }));
      area.value = doc.toString();
      ctx.status('Wgrano wzorzec; zapisz szablon, aby zachować klucz reference.', 'ok');
      void validate();
    } catch (err) {
      ctx.status(`Nie wgrano wzorca: ${errorText(err)}`, 'error');
    } finally {
      refInput.value = '';
    }
  });

  void validate();
  return h(
    'main',
    { class: 'page editor' },
    h(
      'div',
      { class: 'editor-head' },
      h('div', {}, h('h1', {}, `Szablon ${id}`), h('p', { class: 'muted' }, file)),
      h('div', { class: 'controls' }, h('label', { class: 'upload' }, 'Wgraj wzorzec ', refInput), save),
    ),
    h(
      'div',
      { class: 'template-editor' },
      h('section', { class: 'form-pane' }, area, errors),
      h('section', { class: 'preview-pane' }, h('div', { class: 'controls' }, modeToggle, opacityLabel, sampleSelect), h('div', { class: 'preview' }, preview)),
      assistantPanel({ view: 'template', template: id, refresh: ctx.rerender }),
    ),
  );
}
