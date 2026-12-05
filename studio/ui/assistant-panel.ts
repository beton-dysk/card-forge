/**
 * The AI assistant panel (fills the slot of assistant.ts on every view):
 *
 *   prompt + attachments + context chips -> „Zaplanuj” -> plan card (intent, stages, models,
 *   estimate) or the assistant's question -> „Wykonaj” -> progress (SSE) -> diff + previews
 *   -> „Zachowaj” / „Odrzuć”
 *
 * A job may pause for confirmation (status `waiting`, e.g. the design pipeline after card-read,
 * before any picture is paid for): the panel shows „Rozumiem to tak: …”, a wireframe of the
 * layout, the facts and what the rest costs, with „Dalej”, „Popraw” (a correction box: the read
 * runs again with it) and „Anuluj”. The SSE stream stays open meanwhile.
 *
 * A job that made a design (template pipeline) shows it instead: a big preview of the card, its
 * debug overlay, the colour zones and the card recoloured, the slots by role and the zones,
 * the cost, and „Zachowaj i otwórz wygląd” / „Zachowaj i użyj w grze”. Accepting goes to the
 * design (or the games), and the panel keeps links to both.
 *
 * The state lives in this module, so a running job survives a re-render or a view change.
 * UI strings are Polish.
 */
import {
  api,
  jobEventsUrl,
  jobFileUrl,
  previewUrl,
  type Confirmation,
  type DesignSummary,
  type FileChange,
  type JobEvent,
  type JobInfo,
  type JobResult,
  type JobStatus,
  type Plan,
  type PlannedStage,
  type QualityVerdict,
} from './api.ts';
import { setAssistantRenderer, viewIsDirty, type AssistantContext } from './assistant.ts';
import { button, errorText, h } from './dom.ts';
import { jobTarget, type JobTarget, type KnownTypes } from './job-target.ts';
import { compactProgress, counted, stepsLabel, type ProgressItem } from './progress.ts';

const INTENT_LABELS: Record<string, string> = {
  'edit-cards': 'Zmiana kart',
  'add-cards': 'Nowe karty',
  'style-reference': 'Grafika referencyjna stylu',
  art: 'Ilustracja karty',
  icons: 'Ikony',
  'template-from-reference': 'Wygląd karty ze zdjęcia',
  'frame-from-description': 'Wygląd karty z opisu',
  'game-setup': 'Gra i typy kart',
  unknown: 'Nie rozpoznano',
};

const STAGE_LABELS: Record<string, string> = {
  'deck-edit': 'Edycja talii',
  'image-prompt': 'Opis obrazu',
  'image-gen': 'Generowanie obrazu',
  'image-edit': 'Edycja obrazu',
  vectorize: 'Wektoryzacja ikon',
  'card-read': 'Odczyt karty',
  zones: 'Strefy koloru',
  'template-build': 'Budowa wyglądu',
  'template-agent': 'Agent szablonu',
  'game-setup': 'Opis gry',
  'quality-gate': 'Kontrola jakości',
};

/** A job still in progress (running, or paused for confirmation). */
const live = (status: JobStatus | undefined) => status === 'running' || status === 'waiting';

/** Polish names of the slot roles card-read gives (studio/server/pipeline/stages/image-common.ts). */
export const ROLE_LABELS: Record<string, string> = {
  title: 'tytuł',
  subtitle: 'podtytuł',
  body: 'tekst zasad',
  flavour: 'tekst fabularny',
  cost: 'koszt',
  value: 'wartość / liczba',
  icon: 'ikona',
  icons: 'rząd ikon',
  art: 'ilustracja',
  other: 'inne',
};

/** Where a design opens (the template view) and where it is used in a game (the games, design preselected). */
export const designLinks = (template: string) => ({
  open: `#/template/${encodeURIComponent(template)}`,
  game: `#/games?design=${encodeURIComponent(template)}`,
});

/** 0,0123 $ for small amounts, 1,25 $ otherwise. */
export function money(n: number): string {
  const digits = n > 0 && n < 0.01 ? 4 : 2;
  return `${n.toFixed(digits).replace('.', ',')} $`;
}

const billingLabel = (s: Pick<PlannedStage, 'billing' | 'estimateUsd' | 'planUsd' | 'cached'>): string => {
  if (s.cached) return 'z cache, bez kosztów';
  if (s.billing === 'usd') return `ok. ${money(s.estimateUsd)}`;
  if (s.billing === 'claude-plan') return `plan Claude, ok. ${money(s.planUsd)}`;
  return 'bez kosztów';
};

interface PanelState {
  prompt: string;
  attachments: string[];
  /** Context keys the user switched off (reset when the context changes). */
  excluded: Set<string>;
  contextKey: string;
  busy: boolean;
  plan?: Plan;
  job?: JobInfo;
  events: JobEvent[];
  message?: { text: string; kind: 'ok' | 'error' | 'info'; details?: string[] };
  /** Agent step groups of the progress list the user opened (by position), kept across redraws. */
  openGroups: Set<number>;
  /** The design the last accepted job made: the panel keeps links to it. */
  saved?: DesignSummary;
  /** What the last kept result created or changed („Otwórz”). */
  opened?: JobTarget;
  /** The correction typed at a confirmation step („Popraw”). */
  correction: string;
}

const state: PanelState = { prompt: '', attachments: [], excluded: new Set(), contextKey: '', busy: false, events: [], openGroups: new Set(), correction: '' };
/** Card types of the studio's games, so a changed type deck opens its card editor. */
let knownTypes: KnownTypes = {};
export function setKnownTypes(types: KnownTypes): void {
  knownTypes = types;
}
let slot: HTMLElement | null = null;
let context: AssistantContext | null = null;
let source: EventSource | null = null;

/** Tells the header to refresh the spend meter. */
const spendChanged = () => window.dispatchEvent(new Event('cf-spend-changed'));

type ContextKey = 'deck' | 'card' | 'template' | 'game' | 'type';

function currentContext(): { view?: string; deck?: string; card?: string; template?: string; game?: string; type?: string } {
  if (!context) return {};
  const c = { view: context.view, deck: context.deck, card: context.currentCard?.() ?? context.card, template: context.template, game: context.game, type: context.type };
  for (const key of state.excluded) delete c[key as ContextKey];
  // A type belongs to its game: without the game the type means nothing.
  if (!c.game) delete c.type;
  return c;
}

/** The object a finished job created or changed. */
function resultTarget(job: JobInfo): JobTarget | undefined {
  const files = job.result?.files.map((f) => f.path) ?? [];
  return jobTarget(files, state.plan?.target ?? {}, knownTypes);
}

/** Goes to a job's result (a hash route); re-renders when it is the current view. */
function open(target: JobTarget): void {
  if (location.hash === target.hash) context?.refresh();
  else location.hash = target.hash;
}

/**
 * Fills the prompt (e.g. „Nowy wygląd ze zdjęcia”), scrolls to the panel and focuses it; with
 * `attach` it also opens the picture picker. A running job is left alone.
 */
export function presetAssistant(prompt: string, opts: { attach?: boolean } = {}): void {
  if (live(state.job?.status)) {
    slot?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  state.plan = undefined;
  state.job = undefined;
  state.message = undefined;
  state.prompt = prompt;
  redraw();
  slot?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const area = slot?.querySelector('textarea');
  if (area) {
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  }
  if (opts.attach) slot?.querySelector<HTMLInputElement>('input[type="file"]')?.click();
}

function redraw(): void {
  if (!slot || !context) return;
  slot.replaceChildren(...panel());
  slot.dataset.state = state.job ? state.job.status : state.plan ? 'plan' : 'idle';
}

function setMessage(text: string, kind: 'ok' | 'error' | 'info' = 'info', details: string[] = []): void {
  state.message = { text, kind, details };
  redraw();
}

/* ---------------------------------------------------------------- actions */

async function makePlan(): Promise<void> {
  state.busy = true;
  state.opened = undefined;
  state.message = undefined;
  state.plan = undefined;
  redraw();
  try {
    state.plan = await api.plan({ prompt: state.prompt, attachments: state.attachments, context: currentContext() });
  } catch (err) {
    state.message = { text: errorText(err), kind: 'error', details: (err as { details?: string[] }).details ?? [] };
  } finally {
    state.busy = false;
    spendChanged();
    redraw();
  }
}

async function runPlan(): Promise<void> {
  if (!state.plan) return;
  state.busy = true;
  state.message = undefined;
  redraw();
  try {
    state.job = await api.run(state.plan.id);
    state.events = [];
    state.openGroups.clear();
    follow(state.job.id);
  } catch (err) {
    state.message = { text: errorText(err), kind: 'error' };
  } finally {
    state.busy = false;
    redraw();
  }
}

/** Follows a job's progress over SSE until it ends. */
function follow(id: string): void {
  source?.close();
  const es = new EventSource(jobEventsUrl(id));
  source = es;
  const types: JobEvent['type'][] = ['stage', 'call', 'progress', 'confirm', 'done', 'error', 'end'];
  for (const type of types) {
    es.addEventListener(type, (e) => {
      const event = JSON.parse((e as MessageEvent<string>).data) as JobEvent;
      const fresh = !state.events.some((x) => (x as { seq?: number }).seq === (event as { seq?: number }).seq);
      if (fresh) state.events.push(event);
      if (event.type === 'end') void finish(id);
      // The job paused: its state carries the question (status waiting, confirm).
      else if (event.type === 'confirm' && fresh) void refreshJob(id);
      else redraw();
    });
  }
  es.onerror = () => {
    // The server closed the stream (job over) or the connection broke: ask for the state.
    if (es.readyState === EventSource.CLOSED || !live(state.job?.status)) void finish(id);
  };
}

/** Reloads the job's state (e.g. after it paused) and redraws. */
async function refreshJob(id: string): Promise<void> {
  try {
    const job = await api.job(id);
    if (state.job?.id === id) state.job = job;
  } catch (err) {
    state.message = { text: errorText(err), kind: 'error' };
  }
  spendChanged();
  redraw();
}

async function finish(id: string): Promise<void> {
  if (source) {
    source.close();
    source = null;
  }
  await refreshJob(id);
  // The stream broke while the job still runs or waits: follow it again (events are replayed, duplicates skipped).
  if (state.job?.id === id && live(state.job.status)) setTimeout(() => state.job?.id === id && !source && follow(id), 1000);
}

/** „Dalej” or „Popraw” at a confirmation step. */
async function decide(kind: 'continue' | 'correct'): Promise<void> {
  const job = state.job;
  if (!job) return;
  const lastConfirm = () => Math.max(0, ...state.events.map((e) => (e.type === 'confirm' ? ((e as { seq?: number }).seq ?? 0) : 0)));
  const answered = lastConfirm();
  state.busy = true;
  state.message = undefined;
  redraw();
  try {
    state.job = kind === 'continue' ? await api.proceed(job.id) : await api.correct(job.id, state.correction);
    if (kind === 'correct') state.correction = '';
    // A quick re-read may have paused the job again before this answer arrived.
    if (lastConfirm() > answered) await refreshJob(job.id);
    if (!source) follow(job.id);
  } catch (err) {
    state.message = { text: errorText(err), kind: 'error' };
  } finally {
    state.busy = false;
    spendChanged();
    redraw();
  }
}

/** Accepts the job's files; a design then opens (`then: open`) or goes to the games (`then: game`). */
async function accept(then: 'open' | 'game' | 'stay' = 'stay'): Promise<void> {
  const job = state.job;
  if (!job) return;
  if (viewIsDirty() && !confirm('Masz niezapisane zmiany w edytorze. Zachowanie wyniku asystenta przeładuje widok i je odrzuci. Kontynuować?')) return;
  try {
    const target = resultTarget(job);
    const { files } = await api.accept(job.id);
    const design = job.result?.design;
    reset();
    state.saved = design;
    state.opened = design ? undefined : target;
    state.message = design
      ? { text: `Zachowano wygląd „${design.name}” (${files.length} plików). „Cofnij ostatnią zmianę” przywraca poprzednią wersję.`, kind: 'ok' }
      : { text: `Zachowano: ${files.join(', ')}. „Cofnij ostatnią zmianę” przywraca poprzednią wersję.`, kind: 'ok' };
    window.dispatchEvent(new Event('cf-workspace-changed'));
    const next = then === 'stay' ? undefined : design ? designLinks(design.template)[then] : target?.hash;
    if (next && location.hash !== next) {
      // The new route renders the view (and this panel) again.
      location.hash = next;
      return;
    }
    context?.refresh();
    redraw();
  } catch (err) {
    setMessage(errorText(err), 'error');
  }
}

async function reject(message = 'Odrzucono wynik; przestrzeń robocza bez zmian.'): Promise<void> {
  const job = state.job;
  if (!job) return;
  try {
    await api.reject(job.id);
  } catch {
    // Already gone: nothing to discard.
  }
  source?.close();
  source = null;
  reset();
  setMessage(message, 'info');
}

function reset(): void {
  state.opened = undefined;
  state.plan = undefined;
  state.job = undefined;
  state.saved = undefined;
  state.events = [];
  state.message = undefined;
  state.openGroups.clear();
}

/* ---------------------------------------------------------------- views */

function chips(): HTMLElement {
  const box = h('div', { class: 'chips', ariaLabel: 'Kontekst' });
  if (!context) return box;
  const entries: [string, string, string | undefined][] = [
    ['game', 'Gra', context.game],
    ['type', 'Typ', context.type],
    ['deck', 'Talia', context.game ? undefined : context.deck],
    ['card', 'Karta', context.currentCard?.() ?? context.card],
    ['template', 'Szablon', context.game ? undefined : context.template],
  ];
  for (const [key, label, value] of entries) {
    if (!value) continue;
    const off = state.excluded.has(key);
    const chip = h('button', { type: 'button', class: `chip${off ? ' off' : ''}`, title: off ? 'Włącz ten kontekst' : 'Pomiń ten kontekst' }, `${label}: ${value}`);
    chip.setAttribute('aria-pressed', String(!off));
    chip.addEventListener('click', () => {
      if (off) state.excluded.delete(key);
      else state.excluded.add(key);
      redraw();
    });
    box.append(chip);
  }
  return box;
}

function composer(): HTMLElement {
  const area = h('textarea', {
    rows: 4,
    value: state.prompt,
    placeholder: 'Np. „Dodaj 3 karty pułapek z kosztem 2” albo „Popraw opis tej karty, żeby był krótszy”.',
    ariaLabel: 'Prośba do asystenta',
  });
  area.addEventListener('input', () => {
    state.prompt = area.value;
    plan.disabled = state.busy || !area.value.trim();
  });
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && state.prompt.trim()) void makePlan();
  });

  const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true, ariaLabel: 'Załącz obraz' });
  file.addEventListener('change', async () => {
    for (const f of Array.from(file.files ?? [])) {
      try {
        state.attachments.push(await api.upload('uploads', f));
      } catch (err) {
        setMessage(`Nie wgrano ${f.name}: ${errorText(err)}`, 'error');
      }
    }
    redraw();
  });
  const attachments = h(
    'ul',
    { class: 'attachments' },
    ...state.attachments.map((path) =>
      h(
        'li',
        {},
        h('span', {}, path.replace(/^uploads\//, '')),
        button('×', () => {
          state.attachments = state.attachments.filter((p) => p !== path);
          redraw();
        }, { class: 'small', title: 'Usuń załącznik' }),
      ),
    ),
  );
  const plan = button('Zaplanuj', () => makePlan(), { class: 'primary' });
  plan.disabled = state.busy || !state.prompt.trim();
  return h('div', { class: 'composer' }, chips(), area, h('label', { class: 'attach' }, 'Załącz obraz ', file), attachments, plan);
}

function planCard(plan: Plan): HTMLElement {
  const card = h('section', { class: 'plan-card', ariaLabel: 'Plan' });
  const target = [
    plan.target.game && `gra ${plan.target.game}`,
    plan.target.type && `typ ${plan.target.type}`,
    !plan.target.type && plan.target.deck && `talia ${plan.target.deck}`,
    plan.target.card && `karta ${plan.target.card}`,
  ]
    .filter(Boolean)
    .join(', ');
  card.append(h('h3', {}, `${INTENT_LABELS[plan.intent] ?? plan.intent}${target ? ` · ${target}` : ''}`));
  if (plan.configError) card.append(h('p', { class: 'warn small' }, `Plik pipeline.yaml jest błędny, więc używam konfiguracji domyślnej: ${plan.configError}`));
  if (plan.question) {
    const answer = h('input', { type: 'text', ariaLabel: 'Odpowiedź', placeholder: 'Twoja odpowiedź' });
    const send = button('Odpowiedz', async () => {
      if (!answer.value.trim()) return;
      state.prompt = `${state.prompt}\n\nPytanie asystenta: ${plan.question}\nOdpowiedź: ${answer.value.trim()}`;
      await makePlan();
    }, { class: 'primary' });
    card.append(h('p', { class: 'question' }, h('strong', {}, 'Asystent pyta: '), plan.question), h('div', { class: 'row' }, answer, send));
    return card;
  }
  if (plan.unsupported) {
    card.append(h('p', { class: 'warn' }, plan.unsupported));
    return card;
  }
  card.append(
    h(
      'ol',
      { class: 'stages' },
      ...plan.stages.map((s) =>
        h(
          'li',
          {},
          h('strong', {}, STAGE_LABELS[s.stage] ?? s.stage),
          ` — ${s.provider} / ${s.model}${s.effort ? ` (${s.effort})` : ''} · ${billingLabel(s)}`,
          s.fallback ? h('span', { class: 'muted' }, ` · rezerwa: ${s.fallback.provider} / ${s.fallback.model}`) : null,
          // The calls behind the estimate, e.g. „9 × ikona (gpt-image-2.5-flare) ok. 0,06 $”.
          s.calls?.length && !s.cached
            ? h('div', { class: 'muted small' }, s.calls.map((c) => `${c.count} × ${c.label} (${c.model}) ok. ${money(c.usd)}`).join(' · '))
            : null,
        ),
      ),
    ),
    h(
      'p',
      { class: 'estimate' },
      `Szacunek: ${money(plan.estimate.usd)} z budżetu (wydano ${money(plan.budget.spentUsd)} z ${money(plan.budget.limitUsd)})`,
      plan.estimate.planUsd ? ` · plan Claude ok. ${money(plan.estimate.planUsd)}` : '',
      plan.maxUsd !== undefined ? ` · limit zadania ${money(plan.maxUsd)}` : '',
    ),
    h('p', { class: 'muted small' }, `Router: ${plan.router.provider} / ${plan.router.model}${plan.router.cached ? ' (z cache)' : ''}`),
  );
  if (plan.blocked) card.append(h('p', { class: 'error' }, plan.blocked));
  const run = button('Wykonaj', () => runPlan(), { class: 'primary' });
  run.disabled = state.busy || Boolean(plan.blocked);
  card.append(h('div', { class: 'row' }, run, button('Anuluj', () => (reset(), redraw()))));
  return card;
}

function eventLine(e: JobEvent, count = 1): HTMLElement | null {
  switch (e.type) {
    case 'stage':
      return h('li', {}, counted(e.status === 'start' ? `Etap ${STAGE_LABELS[e.stage] ?? e.stage}…` : `✓ ${e.message ?? e.stage}`, count));
    case 'progress':
      return h('li', { class: 'muted' }, counted(e.message, count));
    case 'call': {
      const cost = e.call.cached ? 'z cache' : e.call.billing === 'usd' ? money(e.call.costUsd) : e.call.billing === 'claude-plan' ? `plan Claude ${money(e.call.costUsd)}` : 'bez kosztów';
      return h('li', { class: e.error ? 'warn' : 'muted' }, counted(`${e.call.provider} / ${e.call.model}: ${e.error ? `błąd (${e.error.slice(0, 160)}), ${cost}` : cost}`, count));
    }
    case 'error':
      return h('li', { class: 'error' }, counted(e.message, count));
    case 'confirm':
      return h('li', { class: 'muted' }, counted(`Czekam na potwierdzenie (${STAGE_LABELS[e.stage] ?? e.stage})…`, count));
    default:
      return null;
  }
}

/** One item of the compact progress list; agent steps fold into a <details> showing the latest line. */
function progressItem(item: ProgressItem, index: number): HTMLElement | null {
  if (item.kind === 'event') return eventLine(item.event, item.count);
  const latest = item.lines.at(-1)!;
  const details = h(
    'details',
    { class: 'agent-steps' },
    h('summary', {}, h('strong', {}, `Agent: ${stepsLabel(item.steps)}`), h('span', { class: 'muted' }, ` · ${counted(latest.message, latest.count)}`)),
    h('ol', {}, ...item.lines.map((l) => h('li', { class: 'muted' }, counted(l.message, l.count)))),
  );
  details.open = state.openGroups.has(index);
  details.addEventListener('toggle', () => {
    if (details.open) state.openGroups.add(index);
    else state.openGroups.delete(index);
  });
  return h('li', {}, details);
}

/** A generated picture with its cost (PNG art, style reference, SVG icon). */
function pictureView(jobId: string, change: FileChange, title: string): HTMLElement {
  const cost = change.costUsd === undefined ? '' : change.costUsd > 0 ? ` · ${money(change.costUsd)}` : ' · bez kosztów (cache lub lokalnie)';
  const svg = change.path.endsWith('.svg');
  return h(
    'figure',
    { class: `generated${svg ? ' icon' : ''}` },
    h('img', { src: jobFileUrl(jobId, change.path), alt: title, loading: 'lazy' }),
    h('figcaption', {}, title, h('span', { class: 'muted' }, cost)),
  );
}

/** A unified diff with coloured lines; pictures are shown as pictures. */
function diffView(jobId: string, change: FileChange): HTMLElement {
  const title = `${change.action === 'create' ? 'Nowy plik' : 'Zmiana'}: ${change.path}`;
  if (change.image && (change.binary || change.path.endsWith('.svg'))) {
    const figure = pictureView(jobId, change, title);
    if (!change.diff) return figure;
    return h('div', {}, figure, h('details', {}, h('summary', {}, 'Kod SVG'), diffPre(change.diff)));
  }
  if (change.binary || !change.diff) return h('p', {}, title, change.binary ? ' (plik binarny)' : '');
  return h('details', { open: true }, h('summary', {}, title), diffPre(change.diff));
}

function diffPre(diff: string): HTMLElement {
  const pre = h('pre', { class: 'diff' });
  for (const line of diff.split('\n')) {
    if (!line) continue;
    const kind = line.startsWith('+++') || line.startsWith('---') ? 'meta' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line.startsWith('@@') ? 'hunk' : 'ctx';
    pre.append(h('span', { class: kind }, `${line}\n`));
  }
  return pre;
}

const swatch = (color: string) => {
  const el = h('span', { class: 'swatch', title: color });
  el.style.background = color;
  return el;
};

/** The slots of a design by role, and its colour zones. */
function designTables(design: DesignSummary): HTMLElement[] {
  const slots = h(
    'table',
    { class: 'design-slots small' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Miejsce'), h('th', {}, 'Rola'), h('th', {}, 'Rośnie'), h('th', {}, 'Tekst ze zdjęcia'))),
    h(
      'tbody',
      {},
      ...design.slots.map((s) =>
        h(
          'tr',
          {},
          h('td', {}, h('code', {}, s.id)),
          h('td', {}, ROLE_LABELS[s.role] ?? s.role),
          h('td', {}, s.grow === 'x' ? 'wszerz' : s.grow === 'y' ? 'w dół' : '—'),
          h('td', { class: 'muted' }, s.sample || '—'),
        ),
      ),
    ),
  );
  const zones = design.zones.length
    ? h(
        'ul',
        { class: 'design-zones small' },
        ...design.zones.map((z) =>
          h('li', {}, swatch(z.color), h('code', {}, z.name), ` ${z.color} · ${Math.round(z.coverage * 100)}% karty`, z.description ? h('span', { class: 'muted' }, ` — ${z.description}`) : null),
        ),
      )
    : h('p', { class: 'muted small' }, 'Brak stref koloru: ramka ma stałe kolory.');
  const out: HTMLElement[] = [h('h4', {}, `Miejsca (${design.slots.length})`), slots, h('h4', {}, `Strefy koloru (${design.zones.length})`), zones];
  if (design.zones.length) out.push(h('p', { class: 'muted small' }, 'Typ karty w grze maluje strefę kolorem ze zmiennej (np. kolor: niebieski, żółty, czerwony).'));
  return out;
}

/** A design the job made: big preview, overlays, slots and zones, then the buttons. */
function designResult(job: JobInfo, result: JobResult, design: DesignSummary): HTMLElement[] {
  const shot = (p: JobResult['previews'][number], cls: string, caption: string) =>
    h(
      'figure',
      { class: cls },
      h('a', { href: previewUrl(job.id, p.n), target: '_blank', rel: 'noopener', title: 'Otwórz w pełnym rozmiarze' }, h('img', { src: previewUrl(job.id, p.n), alt: `${caption}: ${p.card}`, loading: 'lazy' })),
      h('figcaption', {}, caption),
    );
  const trim = result.previews.find((p) => p.mode === 'trim') ?? result.previews[0];
  const rest = result.previews.filter((p) => p !== trim);
  const caption = (p: JobResult['previews'][number]) =>
    p.mode === 'zones' ? 'Strefy koloru' : p.mode === 'debug' ? `Nakładka debug: ${p.card.replace(/ \(debug\)$/, '')}` : p.card === 'w innym kolorze' ? 'W innym kolorze' : p.card;
  const quality = qualityBanner(result.quality);
  const failed = result.quality && !result.quality.ok && !result.quality.skipped;
  const out: HTMLElement[] = [
    ...(quality ? [quality] : []),
    h('h3', {}, failed ? `Wygląd z problemami: ${design.name}` : `Nowy wygląd: ${design.name}`),
    h('p', { class: 'muted small' }, `Szablon ${design.template} · talia próbna ${design.deck}`),
  ];
  if (design.understanding) out.push(h('p', { class: 'muted small understanding' }, design.understanding));
  if (trim) out.push(shot(trim, 'design-preview', 'Podgląd karty'));
  else out.push(h('p', { class: 'warn small' }, 'Podgląd nie powstał (zob. ostrzeżenia); wygląd zobaczysz po zachowaniu.'));
  if (rest.length) out.push(h('div', { class: 'previews design-overlays' }, ...rest.map((p) => shot(p, '', caption(p)))));
  out.push(...designTables(design));
  if (result.warnings.length) out.push(h('ul', { class: 'warn small' }, ...result.warnings.map((d) => h('li', {}, d))));
  out.push(h('p', { class: 'muted small' }, `Koszt: ${money(result.costUsd)}${result.planUsd ? ` · plan Claude ${money(result.planUsd)}` : ''}`));
  out.push(
    h(
      'div',
      { class: 'row' },
      button('Zachowaj i otwórz wygląd', () => accept('open'), { class: 'primary' }),
      button('Zachowaj i użyj w grze', () => accept('game')),
      button('Odrzuć', () => reject()),
    ),
  );
  out.push(
    h(
      'details',
      { class: 'small' },
      h('summary', {}, `Szczegóły i pliki (${result.files.length})`),
      ...result.summary.map((s) => h('p', {}, s)),
      result.details.length ? h('ul', {}, ...result.details.map((d) => h('li', {}, d))) : '',
      ...result.files.map((f) => diffView(job.id, f)),
    ),
  );
  return out;
}

/** After „Zachowaj” of a design: where to go next. */
function savedDesign(design: DesignSummary): HTMLElement {
  const links = designLinks(design.template);
  return h(
    'section',
    { class: 'saved-design', ariaLabel: 'Zachowany wygląd' },
    h('p', {}, `Wygląd „${design.name}”: ${design.slots.length} miejsc, ${design.zones.length} ${design.zones.length === 1 ? 'strefa' : 'stref'} koloru.`),
    h('div', { class: 'row' }, h('a', { class: 'button primary', href: links.open }, 'Otwórz wygląd'), h('a', { class: 'button', href: links.game }, 'Użyj w grze')),
  );
}

/** The wireframe SVG as a picture (an <img> never runs anything inside an SVG). */
export const wireframeUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** A paused job's question: what was understood, the wireframe, the rest's cost; Dalej / Popraw / Anuluj. */
function confirmCard(c: Confirmation): HTMLElement {
  const calls = c.remaining.calls.map((x) => `${x.count} × ${x.label} (${x.model}) ok. ${money(x.usd)}`).join(' · ');
  const area = h('textarea', {
    rows: 2,
    value: state.correction,
    placeholder: 'Co poprawić? Np. „Koszt ma być w prawym górnym rogu” albo „Bez ilustracji na całą kartę”.',
    ariaLabel: 'Poprawka',
  });
  const fix = button('Popraw', () => decide('correct'));
  fix.disabled = state.busy || !state.correction.trim() || c.correctionsLeft <= 0;
  area.addEventListener('input', () => {
    state.correction = area.value;
    fix.disabled = state.busy || !area.value.trim() || c.correctionsLeft <= 0;
  });
  const go = button('Dalej', () => decide('continue'), { class: 'primary' });
  go.disabled = state.busy || Boolean(c.blocked);
  return h(
    'section',
    { class: 'confirm-card', ariaLabel: 'Potwierdzenie' },
    h('h3', {}, 'Sprawdź, zanim narysuję'),
    h('p', { class: 'understanding' }, c.understanding),
    h(
      'figure',
      { class: 'wireframe' },
      h('img', { src: wireframeUrl(c.wireframe), alt: 'Szkic układu karty' }),
      h('figcaption', { class: 'muted small' }, 'Szkic układu: niebieskie pola to miejsca na treść, zabarwione obszary przyjmą kolor typu karty.'),
    ),
    h('ul', { class: 'facts small' }, ...c.facts.map((f) => h('li', {}, f))),
    c.warnings.length ? h('ul', { class: 'warn small' }, ...c.warnings.map((w) => h('li', {}, w))) : '',
    h(
      'p',
      { class: 'estimate' },
      `Dalej kosztuje ok. ${money(c.remaining.usd)}`,
      ` · wydano dotąd ${money(c.spentUsd)}`,
      c.maxUsd !== undefined ? ` · limit zadania ${money(c.maxUsd)}` : '',
    ),
    calls ? h('p', { class: 'muted small' }, calls) : '',
    c.blocked ? h('p', { class: 'error' }, c.blocked) : '',
    h('div', { class: 'row' }, go, button('Anuluj', () => reject('Anulowano; nic nie narysowano, przestrzeń robocza bez zmian.'))),
    h(
      'div',
      { class: 'correction' },
      area,
      h('div', { class: 'row' }, fix, h('span', { class: 'muted small' }, c.correctionsLeft > 0 ? `Poprawka to jeszcze jeden odczyt (zostało ${c.correctionsLeft}).` : 'Limit poprawek wyczerpany.')),
    ),
  );
}

/** The quality gate's verdict, at the top of a result: a clear warning when it failed or did not run. */
function qualityBanner(q: QualityVerdict | undefined): HTMLElement | null {
  if (!q || q.ok) return null;
  if (q.skipped) return h('p', { class: 'warn quality' }, `Wynik niesprawdzony (kontrola jakości: ${q.skipped}). Obejrzyj go uważnie, zanim go zachowasz.`);
  return h(
    'div',
    { class: 'error quality', role: 'alert' },
    h('strong', {}, 'Uwaga: kontrola jakości mówi, że to nie wygląda na pojedynczą, czystą kartę z zamówionym układem.'),
    q.problems.length ? h('ul', { class: 'small' }, ...q.problems.map((p) => h('li', {}, p))) : '',
  );
}

function jobView(job: JobInfo): HTMLElement {
  const box = h('section', { class: 'job', ariaLabel: 'Zadanie' });
  const events = state.events.length ? state.events : job.events;
  // A failed job shows its error below the list, so the list leaves it out.
  const items = compactProgress(events, { hideError: job.status === 'failed' });
  const list = h('ol', { class: 'progress' }, ...items.map(progressItem).filter((x): x is HTMLElement => x !== null));
  // A finished design puts its result first: the steps fold away.
  if (job.status === 'done' && job.result?.design) box.append(h('details', { class: 'progress-done' }, h('summary', {}, `Przebieg (${items.length} kroków)`), list));
  else box.append(list);
  if (job.status === 'waiting' && job.confirm) {
    box.append(confirmCard(job.confirm));
    return box;
  }
  if (live(job.status)) {
    box.append(h('p', { class: 'muted' }, 'Trwa…'), h('div', { class: 'row' }, button('Przerwij', () => reject())));
    return box;
  }
  if (job.status === 'failed') {
    box.append(h('p', { class: 'error' }, job.error?.message ?? 'Zadanie nie powiodło się.'));
    if (job.error?.details.length) box.append(h('ul', { class: 'error small' }, ...job.error.details.map((d) => h('li', {}, d))));
    box.append(h('div', { class: 'row' }, button('Zamknij', () => (reset(), redraw()))));
    return box;
  }
  const result = job.result;
  if (job.status !== 'done' || !result) return box;
  if (result.design) {
    box.append(...designResult(job, result, result.design));
    return box;
  }
  const quality = qualityBanner(result.quality);
  if (quality) box.append(quality);
  box.append(h('h3', {}, 'Wynik'));
  for (const s of result.summary) box.append(h('p', {}, s));
  if (result.details.length) box.append(h('ul', { class: 'small' }, ...result.details.map((d) => h('li', {}, d))));
  if (result.warnings.length) box.append(h('ul', { class: 'warn small' }, ...result.warnings.map((d) => h('li', {}, d))));
  box.append(h('p', { class: 'muted small' }, `Koszt: ${money(result.costUsd)}${result.planUsd ? ` · plan Claude ${money(result.planUsd)}` : ''}`));
  if (result.previews.length) {
    // Large and tappable: a tap opens the full-size picture (on a phone, long-press saves it).
    box.append(
      h(
        'div',
        { class: 'previews' },
        ...result.previews.map((p) =>
          h(
            'figure',
            {},
            h('a', { href: previewUrl(job.id, p.n), target: '_blank', rel: 'noopener', title: 'Otwórz w pełnym rozmiarze' }, h('img', { src: previewUrl(job.id, p.n), alt: `Podgląd karty ${p.card}`, loading: 'lazy' })),
            h('figcaption', {}, p.card),
          ),
        ),
      ),
    );
  }
  box.append(...(result.files.length ? result.files.map((f) => diffView(job.id, f)) : [h('p', { class: 'muted' }, 'Brak zmian w plikach.')]));
  const target = resultTarget(job);
  const here = target && location.hash === target.hash;
  box.append(
    h(
      'div',
      { class: 'row' },
      target && !here ? button(`Zachowaj i otwórz ${target.label}`, () => accept('open'), { class: 'primary' }) : null,
      button('Zachowaj', () => accept(), { class: target && !here ? '' : 'primary' }),
      button('Odrzuć', () => reject()),
    ),
  );
  return box;
}

function panel(): Node[] {
  const out: Node[] = [h('h2', {}, 'Asystent')];
  const job = state.job;
  if (!job || job.status === 'failed') out.push(composer());
  if (state.busy) out.push(h('p', { class: 'muted' }, 'Chwileczkę…'));
  if (state.message) {
    out.push(h('p', { class: state.message.kind === 'error' ? 'error' : state.message.kind === 'ok' ? 'ok' : 'muted' }, state.message.text));
    if (state.message.details?.length) out.push(h('ul', { class: 'error small' }, ...state.message.details.map((d) => h('li', {}, d))));
  }
  const opened = state.opened;
  if (opened && !job && location.hash !== opened.hash) out.push(h('div', { class: 'row' }, button(`Otwórz ${opened.label}`, () => open(opened), { class: 'primary' })));
  if (job) out.push(jobView(job));
  else if (state.plan) out.push(planCard(state.plan));
  else if (state.saved) out.push(savedDesign(state.saved));
  return out;
}

/** Redraws the panel after the view's selection changed (e.g. another card: the context chips follow). */
export function refreshAssistantContext(): void {
  if (!live(state.job?.status)) redraw();
}

/** Installs the panel renderer (main.ts calls this once). */
export function installAssistantPanel(): void {
  setAssistantRenderer((el, ctx) => {
    const key = `${ctx.view}|${ctx.deck ?? ''}|${ctx.card ?? ''}|${ctx.template ?? ''}|${ctx.game ?? ''}|${ctx.type ?? ''}`;
    if (key !== state.contextKey) {
      state.contextKey = key;
      state.excluded.clear();
    }
    slot = el;
    context = ctx;
    redraw();
  });
}
