/**
 * Element wizard. An element is a card type of game.yaml. A new element
 * (`#/game/<game>/new-element`) goes through every step; a saved one shows them on two tabs of
 * its page: Pola (`#/game/<game>/element/<element>/fields`: name, kind, steps 3 and 5) and
 * Wygląd (`.../look`: steps 2, 4 and 5, plus links to the design generator).
 *
 * 1. pick the kind (karty, żetony, plansza, inne; display only), name the element and pick its
 *    set (a new element starts in the workshop, „Pracownia”, unless `?set=` or the user says otherwise),
 * 2. pick a design (thumbnails of every design) for the style shown (the style switcher; each
 *    style of the game has its own design, the fields and their slots are shared),
 * 3. tap a slot on the design's debug preview to give it a field: label, kind, required or
 *    optional, whether the element grows with its text,
 * 4. give each colour zone of the design a fixed colour (the design's) or a game variable
 *    (a choice field for it is added),
 * 5. watch the live preview (the type compiled in the browser with the server's compiler,
 *    filled with sample values you can edit), then save: the server validates, migrates the
 *    cards and compiles the type.
 *
 * Every card of a type has the same elements: an optional field only hides its element.
 */
import { parse } from 'yaml';
import { DRAFT_SET, isGameSet, parseGame, typeAssetId, typeStyleAssetId, VARIABLE_FIELD_KINDS, type GameDef, type GameType } from '../../src/game-schema.ts';
import type { CfCardElement } from '../../src/element.ts';
import { autoBind, checkTypeAgainstDesign, type DesignSlot } from '../server/game-compile.ts';
import { api, ApiError, type DesignInfo, type GameView } from './api.ts';
import { assistantPanel } from './assistant.ts';
import { button, debounce, errorText, h } from './dom.ts';
import {
  asciiId,
  fieldIdFor,
  bindingsFromSlots,
  designIdOf,
  fieldsWithoutSlot,
  gameSets,
  GROW_OPTIONS,
  GROWING_KINDS,
  kindLabel,
  kindsForSlot,
  labelFromName,
  newSlotField,
  normalizeField,
  rawGame,
  retargetType,
  setTypeDesign,
  slotsFromBindings,
  setTypeSet,
  setZoneColor,
  slotRect,
  valueColor,
  valueLabel,
  type RawField,
  type RawGame,
  type RawType,
  type RawVariable,
} from './game-model.ts';
import { cardData, cardElement, cardPlaceholder, compileInBrowser, designCard, loadDesign, type Design } from './game-render.ts';
import { missingDesign, shownStyle, styleSwitcher } from './game-style.ts';
import { cardsHash } from './job-target.ts';
import { loadStudioLibrary } from './library.ts';
import { breadcrumbs, elementHead } from './nav.ts';
import { ELEMENT_KINDS, elementHash, gameHash } from './routes.ts';
import { buildTypeForm } from './type-form.ts';
import type { ViewContext } from './view.ts';

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Which steps a saved element shows (its tab); a new element shows all. */
export type WizardPart = 'fields' | 'look';

/** `design`: preselected for a new element (from „Użyj w grze”); `set`: the set a new element starts in (default: the workshop). */
export async function typeWizardView(gameId: string, typeId: string | null, ctx: ViewContext, opts: { design?: string; part?: WizardPart; set?: string } = {}): Promise<HTMLElement> {
  const [view, designs, lib] = await Promise.all([api.game(gameId), api.designs(), loadStudioLibrary()]);
  const crumbs = breadcrumbs([{ label: 'Gry', href: '#/' }, { label: view.game?.name ?? gameId, href: gameHash(gameId) }, { label: typeId ?? 'Nowy element' }]);
  if (!view.game) {
    return h('main', { class: 'page' }, crumbs, h('h1', {}, 'Gra ma błędy'), h('p', {}, 'Popraw game.yaml (Ustawienia gry, Zaawansowane), potem wróć do kreatora.'), h('pre', { class: 'error' }, view.problems.join('\n')));
  }
  const raw = rawGame(parse(view.text));
  raw.types ??= [];
  const existing = typeId === null ? undefined : raw.types.find((t) => t.id === typeId);
  if (typeId !== null && !existing) return h('main', { class: 'page' }, crumbs, h('p', { class: 'error' }, `Gra nie ma elementu „${typeId}”.`));
  return wizard(gameId, view, raw, existing ?? null, designs, lib.library, ctx, crumbs, existing ? (opts.part ?? 'fields') : null, opts.design, opts.set);
}

function wizard(
  gameId: string,
  view: GameView,
  raw: RawGame,
  existing: RawType | null,
  designs: DesignInfo[],
  library: Awaited<ReturnType<typeof loadStudioLibrary>>['library'],
  ctx: ViewContext,
  crumbs: HTMLElement,
  part: WizardPart | null,
  preset?: string,
  presetSet?: string,
): HTMLElement {
  const game = view.game as GameDef;
  const variables: Record<string, RawVariable> = (raw.variables ?? {}) as Record<string, RawVariable>;
  /** The style whose design the wizard picks (the style switcher's). */
  const style = shownStyle(gameId, game.styles);
  const defaultStyle = Object.keys(game.styles)[0]!;
  const t: RawType = existing
    ? structuredClone(existing)
    : { id: '', name: '', kind: 'cards', set: DRAFT_SET, fields: [], ...(preset && designs.some((d) => d.id === preset) ? { designs: { [style.id]: preset } } : {}) };
  if (!existing && presetSet && isGameSet(game, presetSet)) setTypeSet(t, presetSet);
  /**
   * The style whose bindings the slots on the fields stand for (docs/studio.md, „Wiązania
   * miejsc”): the shown style when it has a design, else the first style that has one.
   */
  let slotStyle = designIdOf(t.designs?.[style.id]) !== undefined ? style.id : (Object.keys(game.styles).find((s) => designIdOf(t.designs?.[s]) !== undefined) ?? style.id);
  slotsFromBindings(t, slotStyle);
  /** The element as game.yaml gets it: the slots on the fields written back into the bindings of their style. */
  const asRaw = (): RawType => {
    const out = structuredClone(t);
    bindingsFromSlots(out, slotStyle);
    return out;
  };
  const isNew = existing === null;
  const origIds = new Map<RawField, string>(t.fields.map((f) => [f, f.id]));
  /** Field ids the user typed (they no longer follow the label). */
  const idTouched = new Set<RawField>(t.fields);
  let typeIdTouched = !isNew;
  let saved = JSON.stringify(t);
  ctx.setDirty(() => JSON.stringify(t) !== saved);

  const designCache = new Map<string, Promise<Design>>();
  const design = (id: string) => {
    let p = designCache.get(id);
    if (!p) {
      p = loadDesign(library, id);
      p.catch(() => designCache.delete(id));
      designCache.set(id, p);
    }
    return p;
  };
  /** The design of the shown style. */
  const designOf = () => designIdOf(t.designs?.[style.id]);
  /**
   * The design whose slots the fields map to: the shown style's; on the tab Pola, when the
   * shown style has none yet, the first style's that has one (slots are shared by every style).
   */
  const inheritedDesign = () => style.id !== defaultStyle ? designIdOf(t.designs?.[defaultStyle]) : undefined;
  const layoutDesign = () => designOf() ?? inheritedDesign() ?? (part === 'fields' ? designIdOf(t.designs?.[slotStyle]) : undefined);
  const info = () => designs.find((d) => d.id === layoutDesign());
  let selectedSlot: string | null = null;
  let sample: Record<string, unknown> = {};

  const choicesOf = (): Record<string, { key: string; label: string; color?: string }[]> => {
    const out: Record<string, { key: string; label: string; color?: string }[]> = {};
    for (const f of t.fields) {
      if (f.kind !== 'choice' || !f.variable) continue;
      out[f.id] = Object.entries(variables[f.variable]?.values ?? {}).map(([key, v]) => {
        const color = valueColor(v);
        return { key, label: valueLabel(key, v), ...(color ? { color } : {}) };
      });
    }
    return out;
  };

  /** Sample values: every field filled, so the preview shows every element. */
  const fillSample = () => {
    const next: Record<string, unknown> = {};
    const choices = choicesOf();
    for (const f of t.fields) {
      if (sample[f.id] !== undefined) next[f.id] = sample[f.id];
      else if (f.kind === 'choice') next[f.id] = choices[f.id]?.[0]?.key;
      else if (f.kind === 'number') next[f.id] = f.range?.[0] ?? 1;
      else if (f.kind === 'text' || f.kind === 'richtext' || f.kind === 'value') next[f.id] = f.label;
      else if (f.kind === 'amounts') {
        // The first two values of the dictionary: 1 and 2 (a bare icon and a count).
        const keys = Object.keys(variables[f.variable ?? '']?.values ?? {}).slice(0, 2);
        if (keys.length) next[f.id] = Object.fromEntries(keys.map((k, i) => [k, i + 1]));
      } else if (f.kind === 'effects') {
        const first = Object.keys(game.effects)[0];
        if (first) next[f.id] = [{ type: first }];
      }
    }
    sample = next;
  };

  /* ------------------------------------------------------------ model -> game */

  const candidate = (): RawGame => {
    const types = (raw.types ?? []).filter((x) => x !== existing);
    const at = existing ? (raw.types ?? []).indexOf(existing) : types.length;
    const mine = { ...asRaw(), id: t.id || 'nowy-typ', name: t.name || 'Nowy typ' };
    types.splice(at, 0, mine);
    return { ...raw, types };
  };

  /** The type validated as the server will (Polish problems), or the problems. */
  const parsedType = (): { type: GameType | null; problems: string[] } => {
    const r = parseGame(candidate());
    const index = existing ? (raw.types ?? []).indexOf(existing) : (raw.types ?? []).length;
    if (!r.ok) {
      const mine = r.problems.filter((p) => p.startsWith(`types.${index}.`)).map((p) => p.replace(/^types\.\d+\./, ''));
      return { type: null, problems: mine.length ? mine : r.problems };
    }
    return { type: r.game.types[index]!, problems: [] };
  };

  /* ------------------------------------------------------------ elements */

  const nameInput = h('input', { type: 'text', value: t.name, placeholder: 'np. Kabel', autocomplete: 'off' });
  const idInput = h('input', { type: 'text', value: t.id, placeholder: 'np. kabel', spellcheck: false, autocapitalize: 'off', disabled: !isNew });
  nameInput.addEventListener('input', () => {
    t.name = nameInput.value;
    if (isNew && !typeIdTouched) {
      t.id = nameInput.value.trim() ? asciiId(nameInput.value, 'element') : '';
      idInput.value = t.id;
    }
    schedulePreview();
  });
  idInput.addEventListener('input', () => {
    typeIdTouched = true;
    t.id = idInput.value.trim();
  });

  /** The element's kind: display only (lists, badges), every kind compiles the same. */
  const kindGroup = h('div', { class: 'choice-group', role: 'radiogroup', ariaLabel: 'Rodzaj elementu' });
  for (const [kind, label] of Object.entries(ELEMENT_KINDS)) {
    const b = h('button', { type: 'button', class: 'choice', textContent: label });
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String((t.kind ?? 'cards') === kind));
    b.dataset.kind = kind;
    b.addEventListener('click', () => {
      t.kind = kind;
      for (const x of kindGroup.querySelectorAll('button')) x.setAttribute('aria-checked', String(x === b));
    });
    kindGroup.append(b);
  }

  /** The set of a new element (moving a saved one: the game page). */
  const setSelect = h('select', { ariaLabel: 'Zestaw' });
  for (const s of gameSets(game.expansions)) setSelect.append(h('option', { value: s.id, textContent: s.label }));
  setSelect.value = t.set ?? 'base';
  setSelect.addEventListener('change', () => setTypeSet(t, setSelect.value));

  const designGrid = h('div', { class: 'design-grid', role: 'radiogroup', ariaLabel: 'Wygląd' });
  const stage = h('div', { class: 'slot-stage' });
  const slotLegend = h('ul', { class: 'slot-legend' });
  const editorBox = h('div', { class: 'slot-editor' });
  const looseBox = h('div', {});
  const zonesBox = h('div', {});
  const previewBox = h('div', { class: 'preview' });
  const sampleBox = h('div', {});
  const problemsBox = h('div', { class: 'wizard-problems' });
  const layoutSection = h('section', { class: 'wizard-step' });
  let debugCard: CfCardElement | null = null;
  let typeCard: CfCardElement | null = null;

  /* ------------------------------------------------------------ design choice */

  const renderDesigns = async () => {
    if (!designs.length) {
      designGrid.replaceChildren(h('p', { class: 'muted' }, 'Nie ma jeszcze żadnego wyglądu. Zrób go generatorem wyglądu („Nowy wygląd ze zdjęcia / z opisu”).'));
      return;
    }
    designGrid.replaceChildren(
      ...designs.map((d) => {
        const b = h('button', { type: 'button', class: 'design-pick', title: d.id });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(d.id === designOf()));
        b.dataset.design = d.id;
        const holder = h('div', { class: 'thumb-card' }, cardPlaceholder('…'));
        b.append(holder, h('span', { class: 'design-name' }, d.name ?? d.id));
        if (d.traced) b.append(h('span', { class: 'badge', title: 'Odrysowany ze zdjęcia: zostaje prywatny' }, 'ze zdjęcia'));
        design(d.id)
          .then((x) => holder.replaceChildren(designCard(x.loaded)))
          .catch(() => holder.replaceChildren(cardPlaceholder('błąd')));
        b.addEventListener('click', () => void pickDesign(d.id));
        return b;
      }),
    );
  };

  const pickDesign = async (id: string) => {
    if (id === designOf()) return;
    const d = designs.find((x) => x.id === id)!;
    // Bindings belong to the style: the slots of the style they came from are kept there, and
    // carried over to the new design where it has the same slots.
    if (slotStyle !== style.id) {
      bindingsFromSlots(t, slotStyle, true);
      slotStyle = style.id;
    }
    setTypeDesign(t, style.id, id);
    const lost = retargetType(t, d.slots, [...d.zones.map((z) => z.name), ...Object.keys(d.vars)]);
    // Nothing carried over: the slots are proposed by role and kind (as the server does on save).
    if (!t.fields.some((f) => f.slot !== undefined)) {
      const proposed = autoBind({ fields: t.fields.map((f) => ({ ...f, required: f.required === true })) as GameType['fields'], colorBy: t.colorBy ?? {} }, d.slots);
      for (const [slot, b] of Object.entries(proposed.bind)) {
        const f = typeof b === 'string' ? t.fields.find((x) => x.id === b) : undefined;
        if (f) f.slot = slot;
      }
    }
    selectedSlot = null;
    for (const b of designGrid.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.design === id));
    renderInheritance();
    if (lost.length) ctx.status(`Nowy wygląd nie ma miejsc dla pól: ${lost.join(', ')}. Przypisz je ponownie albo usuń.`, 'info');
    await renderLayout();
  };

  /* ------------------------------------------------------------ slots */

  const fieldIn = (slot: string) => t.fields.find((f) => f.slot === slot);

  const renderOverlay = () => {
    const d = info();
    const layer = stage.querySelector('.slot-layer');
    if (!d || !layer) return;
    design(d.id).then((x) => {
      const bleed = x.loaded.def.bleed;
      layer.replaceChildren(
        ...d.slots.map((s) => {
          const r = slotRect(s.box, d.size, bleed, 'debug');
          const icon = s.slot.endsWith(':icon');
          const field = fieldIn(s.slot);
          const b = h('button', { type: 'button', class: `slot${field ? ' assigned' : ''}${icon ? ' icon-slot' : ''}`, title: `${s.slot} (${s.type})` }, field ? field.label : icon ? '◆' : s.slot);
          const pos = icon
            ? `left:${r.left + r.width * 0.55}%;top:${r.top}%;width:${r.width * 0.45}%;height:${r.height * 0.5}%`
            : `left:${r.left}%;top:${r.top}%;width:${r.width}%;height:${r.height}%`;
          b.setAttribute('style', pos);
          b.dataset.slot = s.slot;
          if (s.slot === selectedSlot) b.setAttribute('aria-pressed', 'true');
          b.addEventListener('click', () => selectSlot(s.slot));
          return b;
        }),
      );
    });
    slotLegend.replaceChildren(
      ...d.slots.map((s) => {
        const field = fieldIn(s.slot);
        const b = h('button', { type: 'button', class: 'slot-item' }, h('code', {}, s.slot), ' ', field ? h('strong', {}, `→ ${field.label}`) : h('span', { class: 'muted' }, 'wolne'));
        b.dataset.slot = s.slot;
        if (s.slot === selectedSlot) b.setAttribute('aria-pressed', 'true');
        b.addEventListener('click', () => selectSlot(s.slot));
        return h('li', {}, b);
      }),
    );
  };

  const selectSlot = (slot: string) => {
    selectedSlot = slot;
    renderOverlay();
    renderEditor();
    editorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  /** The editor of one field (in a slot, or a choice field without one). */
  const fieldEditor = (field: RawField, slot: DesignSlot | null): HTMLElement => {
    const changed = (structural = false) => {
      Object.assign(field, normalizeField(field, variables));
      for (const k of Object.keys(field) as (keyof RawField)[]) if (field[k] === undefined) delete field[k];
      if (structural) {
        renderEditor();
        renderLoose();
        renderSample();
      }
      renderOverlay();
      schedulePreview();
    };
    const label = h('input', { type: 'text', value: field.label, autocomplete: 'off' });
    const id = h('input', { type: 'text', value: field.id, spellcheck: false, autocapitalize: 'off' });
    label.addEventListener('input', () => {
      field.label = label.value;
      if (!idTouched.has(field)) {
        field.id = fieldIdFor(label.value || 'pole', t, field);
        id.value = field.id;
      }
      changed();
    });
    label.addEventListener('change', () => renderSample());
    id.addEventListener('input', () => {
      idTouched.add(field);
      field.id = id.value.trim();
      changed();
    });
    id.addEventListener('change', () => renderSample());

    const kinds = slot ? kindsForSlot(slot) : (['choice'] as const);
    const kind = h('select', {});
    for (const k of kinds) kind.append(h('option', { value: k, textContent: kindLabel(k) }));
    kind.value = field.kind;
    kind.disabled = kinds.length < 2;
    kind.addEventListener('change', () => {
      field.kind = kind.value as RawField['kind'];
      delete sample[field.id];
      changed(true);
    });

    const rows: (HTMLElement | null)[] = [
      h('label', {}, 'Etykieta ', label),
      h('label', {}, 'Rodzaj ', kind),
    ];
    if (VARIABLE_FIELD_KINDS.includes(field.kind)) {
      const variable = h('select', {});
      for (const [vid, v] of Object.entries(variables)) variable.append(h('option', { value: vid, textContent: v.label ?? vid }));
      if (!Object.keys(variables).length) variable.append(h('option', { value: '', textContent: '(gra nie ma słowników)' }));
      variable.value = field.variable ?? '';
      variable.addEventListener('change', () => {
        field.variable = variable.value || undefined;
        delete sample[field.id];
        changed(true);
      });
      rows.push(h('label', {}, 'Słownik gry ', variable));
    }
    const required = h('input', { type: 'checkbox', checked: field.required === true });
    required.addEventListener('change', () => {
      field.required = required.checked;
      changed();
    });
    rows.push(h('label', { class: 'check' }, required, ' Wymagane (każda karta je ma); bez tego puste pole chowa swój element'));
    if (slot?.canGrow && GROWING_KINDS.includes(field.kind)) {
      const group = h('div', { class: 'choice-group', role: 'radiogroup', ariaLabel: 'Rośnie z tekstem' });
      for (const o of GROW_OPTIONS) {
        const b = h('button', { type: 'button', class: 'choice', textContent: o.label });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(field.grow === o.grow));
        b.addEventListener('click', () => {
          if (o.grow === undefined) delete field.grow;
          else field.grow = o.grow;
          for (const x of group.querySelectorAll('button')) x.setAttribute('aria-checked', String(x === b));
          changed();
        });
        group.append(b);
      }
      rows.push(h('div', { class: 'field-row' }, h('span', { class: 'label' }, 'Dłuższy tekst poszerza element: '), group));
    }
    if (field.kind === 'number') {
      const from = h('input', { type: 'number', value: field.range ? String(field.range[0]) : '', placeholder: 'od', ariaLabel: 'Zakres od' });
      const to = h('input', { type: 'number', value: field.range ? String(field.range[1]) : '', placeholder: 'do', ariaLabel: 'Zakres do' });
      const setRange = () => {
        if (from.value === '' || to.value === '') delete field.range;
        else field.range = [Number(from.value), Number(to.value)];
        changed();
      };
      from.addEventListener('change', setRange);
      to.addEventListener('change', setRange);
      rows.push(h('div', { class: 'field-row' }, h('span', { class: 'label' }, 'Zakres '), from, ' – ', to));
    }
    const help = h('input', { type: 'text', value: field.help ?? '', placeholder: 'np. numer kabla 1–12' });
    help.addEventListener('input', () => {
      field.help = help.value || undefined;
      changed();
    });
    rows.push(h('label', {}, 'Podpowiedź w formularzu ', help));
    rows.push(h('details', { class: 'more' }, h('summary', {}, 'Id pola'), h('label', {}, 'Id (klucz w talii) ', id), h('p', { class: 'muted small' }, 'Zmiana id przenosi wartości wszystkich kart.')));
    const remove = button(slot ? 'Usuń pole z tego miejsca' : 'Usuń pole', () => {
      t.fields = t.fields.filter((f) => f !== field);
      if (t.colorBy && field.kind === 'choice' && !t.fields.some((f) => f.kind === 'choice' && f.variable === field.variable)) {
        for (const [target, v] of Object.entries(t.colorBy)) if (v === field.variable) delete t.colorBy[target];
        if (!Object.keys(t.colorBy).length) delete t.colorBy;
      }
      renderEditor();
      renderLoose();
      renderZones();
      renderSample();
      renderOverlay();
      schedulePreview();
    }, { class: 'small danger' });
    const box = h('div', { class: 'field-editor' }, ...rows, h('div', { class: 'row' }, remove));
    box.dataset.field = field.id;
    return box;
  };

  const renderEditor = () => {
    const d = info();
    const slot = d?.slots.find((s) => s.slot === selectedSlot);
    if (!d || !slot) {
      editorBox.replaceChildren(h('p', { class: 'muted' }, 'Dotknij miejsca na karcie (ramki na podglądzie albo listy obok), aby przypisać mu pole.'));
      return;
    }
    const field = fieldIn(slot.slot);
    const title = h('h3', {}, `Miejsce „${slot.slot}”`, h('span', { class: 'muted small' }, ` · ${slot.type}, pole wyglądu „${slot.field}”`));
    if (!field) {
      // A field without a slot that this slot accepts can move here.
      const movable = t.fields.filter((f) => f.slot === undefined && slot.accepts.includes(f.kind));
      editorBox.replaceChildren(
        title,
        h('p', { class: 'muted' }, 'To miejsce jest wolne: bez pola jego element (i to, co z nim związane) znika z kart tego typu.'),
        h(
          'div',
          { class: 'row' },
          button('Przypisz nowe pole', () => {
            const f = newSlotField(slot, t);
            if (f.kind === 'choice') f.variable = Object.keys(variables)[0];
            t.fields.push(normalizeField(f, variables));
            renderEditor();
            renderSample();
            renderOverlay();
            schedulePreview();
            editorBox.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
          }, { class: 'primary' }),
          ...movable.map((f) =>
            button(`Przenieś tu „${f.label}”`, () => {
              f.slot = slot.slot;
              renderEditor();
              renderLoose();
              renderOverlay();
              schedulePreview();
            }),
          ),
        ),
      );
      return;
    }
    editorBox.replaceChildren(title, fieldEditor(field, slot));
  };

  /** Fields without a slot: choice fields that only colour zones (and fields left without a slot). */
  const renderLoose = () => {
    const loose = t.fields.filter((f) => f.slot === undefined);
    const add = button('Dodaj pole wyboru (np. kolor)', () => {
      const ids = Object.keys(variables);
      const vid = ids.find((v) => !t.fields.some((f) => f.kind === 'choice' && f.variable === v)) ?? ids[0];
      if (!vid) {
        ctx.status('Gra nie ma zmiennych. Dodaj zmienną (np. kolor) w ustawieniach gry.', 'error');
        return;
      }
      const label = variables[vid]?.label ?? labelFromName(vid);
      t.fields.push({ id: fieldIdFor(label, t), label, kind: 'choice', variable: vid, required: true });
      renderLoose();
      renderSample();
      schedulePreview();
    }, { class: 'small' });
    looseBox.replaceChildren(
      h('h3', {}, 'Pola bez miejsca na karcie'),
      h('p', { class: 'muted small' }, `Np. kolor kabla: nie ma swojego napisu, tylko barwi strefę (${part === 'fields' ? '„Kolory stref” w zakładce Wygląd' : 'niżej, „Kolory stref”'}).`),
      ...loose.map((f) => fieldEditor(f, null)),
      ...(fieldsWithoutSlot(t).length ? [h('p', { class: 'muted small' }, `Tych pól ten wygląd nie pokazuje (zostają danymi kart): ${fieldsWithoutSlot(t).map((f) => f.label).join(', ')}. Aby je pokazać, dotknij wolnego miejsca i wybierz „Przenieś tu”.`)] : []),
      h('div', { class: 'row' }, add),
    );
  };

  /** Colour zones and colour vars of the design: fixed (the design's colour) or a game variable. */
  const renderZones = () => {
    const d = info();
    if (!d) return zonesBox.replaceChildren();
    const targets = [
      ...d.zones.map((z) => ({ name: z.name, label: `strefa ${z.name}`, color: z.color })),
      ...Object.entries(d.vars)
        .filter(([, v]) => HEX.test(v.trim()))
        .map(([name, v]) => ({ name, label: `kolor ${name}`, color: v })),
    ];
    if (!targets.length) {
      zonesBox.replaceChildren(h('h3', {}, 'Kolory stref'), h('p', { class: 'muted small' }, 'Ten wygląd nie ma stref do barwienia.'));
      return;
    }
    const list = h('ul', { class: 'zones' });
    for (const target of targets) {
      const select = h('select', { ariaLabel: `Kolor: ${target.label}` });
      select.append(h('option', { value: '', textContent: 'stały kolor z wyglądu' }));
      for (const [vid, v] of Object.entries(variables)) select.append(h('option', { value: vid, textContent: `zmienna gry: ${v.label ?? vid}` }));
      select.value = t.colorBy?.[target.name] ?? '';
      select.addEventListener('change', () => {
        setZoneColor(t, target.name, select.value || null, variables);
        renderLoose();
        renderSample();
        schedulePreview();
      });
      const fixed = /^#/.test(target.color) ? target.color : '#888888';
      list.append(h('li', {}, h('span', { class: 'swatch', style: `background:${fixed}`, title: target.color }), h('span', { class: 'zone-name' }, target.label), select));
    }
    zonesBox.replaceChildren(
      h('h3', {}, 'Kolory stref'),
      h('p', { class: 'muted small' }, 'Strefa może mieć stały kolor albo brać go z wartości zmiennej gry na karcie (np. kolor kabla).'),
      ...(Object.keys(variables).length ? [] : [h('p', { class: 'warn small' }, 'Gra nie ma zmiennych: dodaj je w ustawieniach gry (np. kolor: niebieski, żółty, czerwony).')]),
      list,
    );
  };

  /* ------------------------------------------------------------ preview */

  let run = 0;
  const showPreview = async () => {
    const mine = ++run;
    const d = info();
    const { type, problems } = parsedType();
    const notes: string[] = [...problems];
    /** Not blocking: what the design leaves out or ignores. */
    const notices: string[] = [];
    if (!d) {
      previewBox.replaceChildren(cardPlaceholder('Wybierz wygląd'));
    } else if (type) {
      try {
        const x = await design(d.id);
        const bind = type.bindings[slotStyle] ?? {};
        notes.push(...checkTypeAgainstDesign(type, x, bind));
        if (mine !== run) return;
        if (!notes.length) {
          const compiled = await compileInBrowser(library, gameId, game, type, x, bind);
          if (mine !== run) return;
          fillSample();
          if (!typeCard || !previewBox.contains(typeCard)) {
            typeCard = cardElement(compiled.template, cardData(sample, 'przyklad'));
            previewBox.replaceChildren(typeCard);
          } else {
            typeCard.template = compiled.template;
            typeCard.card = cardData(sample, 'przyklad');
          }
          if (compiled.dropped.length) notices.push(`Bez pola (znikną z kart): ${compiled.dropped.join(', ')}.`);
          notices.push(...compiled.warnings);
        }
      } catch (err) {
        notes.push(errorText(err));
      }
    }
    if (mine !== run) return;
    const blocking = notes;
    problemsBox.replaceChildren(
      blocking.length ? h('ul', { class: 'error small' }, ...blocking.map((n) => h('li', {}, n))) : h('p', { class: 'ok small' }, d ? 'Element pasuje do wyglądu.' : ''),
      ...(notices.length ? [h('ul', { class: 'muted small' }, ...notices.map((n) => h('li', {}, n)))] : []),
    );
    previewBox.classList.toggle('stale', blocking.length > 0);
  };
  const schedulePreview = debounce(() => void showPreview(), 120);

  const renderSample = () => {
    fillSample();
    const { type } = parsedType();
    if (!type) {
      sampleBox.replaceChildren(h('p', { class: 'muted small' }, 'Przykładowe wartości pojawią się, gdy element będzie poprawny.'));
      return;
    }
    const form = buildTypeForm({
      type,
      game,
      choices: choicesOf(),
      values: sample,
      template: typeCard?.template ?? null,
      onChange: (field, value) => {
        if (value === undefined) sample[field] = '';
        else sample[field] = value;
        if (typeCard) typeCard.card = cardData(sample, 'przyklad');
      },
    });
    sampleBox.replaceChildren(h('details', { class: 'sample', open: true }, h('summary', {}, 'Przykładowe wartości (tylko do podglądu)'), form.element));
  };

  const renderLayout = async () => {
    const d = info();
    if (!d) {
      layoutSection.replaceChildren(
        h('h2', {}, 'Pola w miejscach na karcie'),
        h('p', { class: 'muted' }, `Najpierw wybierz wygląd${Object.keys(game.styles).length > 1 ? ` (styl „${style.label}”)` : ''}.`, ...(existing ? [' ', h('a', { href: elementHash(gameId, existing.id, 'look') }, 'Wybierz wygląd')] : [])),
      );
      schedulePreview();
      return;
    }
    stage.replaceChildren(cardPlaceholder('…'));
    layoutSection.replaceChildren(
      h('h2', {}, part === null ? '3. Pola w miejscach na karcie' : 'Pola w miejscach na karcie'),
      h('p', { class: 'muted' }, 'Ramki na wyglądzie to miejsca na treść. Dotknij miejsca i nadaj mu pole: etykietę, rodzaj, czy jest wymagane i czy rośnie z tekstem.'),
      h(
        'div',
        { class: 'wizard-grid' },
        h('div', { class: 'slots-pane' }, stage, slotLegend),
        // Colour zones belong to the look: on the tab Wygląd they have their own section.
        h('div', { class: 'fields-pane' }, editorBox, looseBox, part === null ? zonesBox : null),
      ),
    );
    try {
      const x = await design(d.id);
      if (info()?.id !== d.id) return;
      debugCard = designCard(x.loaded, 'debug');
      stage.replaceChildren(debugCard, h('div', { class: 'slot-layer' }));
    } catch (err) {
      stage.replaceChildren(h('pre', { class: 'error' }, errorText(err)));
    }
    renderOverlay();
    renderEditor();
    renderLoose();
    renderZones();
    renderSample();
    schedulePreview();
  };

  /* ------------------------------------------------------------ save */

  const message = h('div', { class: 'save-message' });
  const save = async (thenCards: boolean) => {
    message.replaceChildren();
    const fail = (text: string, details: string[] = []) =>
      message.replaceChildren(h('p', { class: 'error' }, text), ...(details.length ? [h('ul', { class: 'error small' }, ...details.map((d) => h('li', {}, d)))] : []));
    t.name = t.name.trim();
    if (!t.name) return fail('Nadaj elementowi nazwę (np. Kabel).');
    if (isNew) {
      if (!/^[a-z][a-z0-9_-]*$/.test(t.id)) return fail('Id elementu: małe litery bez polskich znaków, cyfry, _ lub -, na początku litera.');
      if ((raw.types ?? []).some((x) => x.id === t.id)) return fail(`Gra ma już element „${t.id}”.`);
    }
    if (!t.fields.length) return fail(part === 'look' ? 'Element nie ma jeszcze pól: przypisz je w zakładce Pola.' : 'Element potrzebuje co najmniej jednego pola: dotknij miejsca na karcie i przypisz pole.');
    const types = (raw.types ?? []).filter((x) => x !== existing);
    const at = existing ? (raw.types ?? []).indexOf(existing) : types.length;
    const mine = asRaw();
    types.splice(at, 0, mine);
    const renames: Record<string, string> = {};
    for (const f of t.fields) {
      const old = origIds.get(f);
      if (old !== undefined && old !== f.id) renames[old] = f.id;
    }
    const body = { game: { ...raw, types }, ...(Object.keys(renames).length && !isNew ? { renames: { [t.id]: renames } } : {}) };
    let result;
    try {
      result = await api.saveGame(gameId, body);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && confirm(`${err.message}\n\n${err.details.join('\n')}\n\nPrzenieść te wartości do _removed.yaml i zapisać?`)) {
        try {
          result = await api.saveGame(gameId, { ...body, confirmRemove: true });
        } catch (again) {
          return fail(errorText(again), again instanceof ApiError ? again.details : []);
        }
      } else return fail(errorText(err), err instanceof ApiError ? err.details : []);
    }
    saved = JSON.stringify(t);
    const status = result.view.types.find((x) => x.id === t.id);
    if (status?.problems.length) {
      fail('Zapisano, ale elementu nie da się jeszcze zbudować:', status.problems);
      return;
    }
    ctx.status(`Zapisano element „${t.name}”${status ? ` (${status.cards} kart)` : ''}.`, 'ok');
    ctx.setDirty(null);
    if (thenCards) location.hash = cardsHash(gameId, t.id);
    else if (isNew) location.hash = elementHash(gameId, t.id, 'fields');
    else ctx.rerender();
  };

  void renderDesigns();
  void renderLayout();

  const assetNote = existing
    ? h('p', { class: 'muted small' }, `Karty (wspólne dla stylów): decks/${typeAssetId(gameId, existing.id)}/deck.yaml · zbudowany szablon stylu „${style.label}”: templates/${typeStyleAssetId(gameId, existing.id, style.id)}/`)
    : null;
  const missingBox = h('div', {});
  const renderInheritance = () => {
    missingBox.replaceChildren();
    if (!existing) return;
    if (inheritedDesign()) {
      if (!designOf()) {
        missingBox.append(h('p', { class: 'muted' }, 'Ten element dziedziczy wygląd domyślny. Wybierz inny wygląd poniżej, żeby zmienić go tylko w tym stylu.'));
        return;
      }
      missingBox.append(button('Przywróć wygląd domyślny', async () => {
        setTypeDesign(t, style.id, null);
        slotStyle = defaultStyle;
        slotsFromBindings(t, slotStyle);
        selectedSlot = null;
        for (const choice of designGrid.querySelectorAll('button')) choice.setAttribute('aria-checked', 'false');
        renderInheritance();
        await renderLayout();
      }, { class: 'small' }));
    } else if (!designOf()) missingBox.append(missingDesign(gameId, existing.id, style, { pick: false }));
  };
  renderInheritance();
  const nameRow = h('div', { class: 'row' }, h('label', {}, 'Nazwa elementu ', nameInput), h('label', {}, 'Id ', idInput));
  const kindRow = h('div', { class: 'field-row' }, h('span', { class: 'label' }, 'Rodzaj: '), kindGroup);
  // The design generator: the assistant on „Wygląd kart”, preset for a photo or a description.
  const generator = h(
    'p',
    { class: 'generator-links' },
    'Brak pasującego wyglądu? ',
    h('a', { href: '#/designs?generate=photo' }, 'Nowy wygląd ze zdjęcia'),
    ' · ',
    h('a', { href: '#/designs?generate=description' }, 'Nowy wygląd z opisu'),
    h('span', { class: 'muted small' }, ' (generator wyglądu; gotowy wygląd wybierzesz tutaj)'),
  );
  const preview = h(
    'section',
    { class: 'wizard-step wizard-preview' },
    h('h2', {}, part === null ? '4. Podgląd' : 'Podgląd'),
    h('div', { class: 'preview-row' }, previewBox, h('div', {}, problemsBox, sampleBox)),
  );
  const actions = h(
    'div',
    { class: 'wizard-actions' },
    button('Zapisz', () => save(false)),
    button('Zapisz i przejdź do kart', () => save(true), { class: 'primary' }),
    message,
  );

  let steps: (HTMLElement | null)[];
  if (part === 'look') {
    steps = [
      h('p', { class: 'lead' }, `Wygląd elementu w stylu „${style.label}”: ramka, miejsca na treść i strefy koloru. Po zmianie wyglądu pola zostają w miejscach o tych samych nazwach. Inny styl: przełącznik wyżej.`),
      missingBox,
      h('section', { class: 'wizard-step' }, h('h2', {}, 'Wybór wyglądu'), generator, designGrid),
      h('section', { class: 'wizard-step' }, zonesBox),
      preview,
      actions,
    ];
  } else if (part === 'fields') {
    steps = [
      h('p', { class: 'lead' }, 'Każda karta elementu ma te same pola w tych samych miejscach; puste pole opcjonalne tylko chowa swój element.'),
      h('section', { class: 'wizard-step' }, h('h2', {}, 'Nazwa i rodzaj'), nameRow, kindRow),
      layoutSection,
      preview,
      actions,
      assetNote,
    ];
  } else {
    steps = [
      h('p', { class: 'lead' }, `Gra ${game.name}. Element to np. karty jednego rodzaju, żetony albo plansza: każda jego karta ma te same pola w tych samych miejscach.`),
      h(
        'section',
        { class: 'wizard-step' },
        h('h2', {}, '1. Rodzaj i nazwa'),
        kindRow,
        nameRow,
        h('div', { class: 'row' }, h('label', {}, 'Zestaw ', setSelect), h('span', { class: 'muted small' }, 'Nowy element zaczyna w pracowni (nie jest publikowany); do gry albo dodatku przeniesiesz go na stronie gry.')),
      ),
      h('section', { class: 'wizard-step' }, h('h2', {}, Object.keys(game.styles).length > 1 ? `2. Wygląd (styl „${style.label}”)` : '2. Wygląd'), generator, designGrid),
      layoutSection,
      preview,
      actions,
    ];
  }
  const switcher = styleSwitcher(gameId, view, ctx);
  const head = existing && part ? elementHead({ id: gameId, name: game.name }, { id: existing.id, name: existing.name, kind: existing.kind }, part, switcher) : [crumbs, h('div', { class: 'page-title' }, h('h1', {}, 'Nowy element'), switcher)];
  return h(
    'main',
    { class: `page wizard${part ? ` wizard-${part}` : ''}` },
    ...head,
    ...steps,
    assistantPanel({ view: 'type', game: gameId, ...(existing ? { type: existing.id } : {}), refresh: ctx.rerender }),
  );
}
