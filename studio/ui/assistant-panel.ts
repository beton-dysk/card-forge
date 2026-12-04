/**
 * The AI assistant panel (fills the slot of assistant.ts on every view):
 *
 *   prompt + attachments + context chips -> „Zaplanuj” -> plan card (intent, stages, models,
 *   estimate) or the assistant's question -> „Wykonaj” -> progress (SSE) -> diff + previews
 *   -> „Zachowaj” / „Odrzuć”
 *
 * The state lives in this module, so a running job survives a re-render or a view change.
 * UI strings are Polish.
 */
import { api, jobEventsUrl, jobFileUrl, previewUrl, type FileChange, type JobEvent, type JobInfo, type Plan, type PlannedStage } from './api.ts';
import { setAssistantRenderer, viewIsDirty, type AssistantContext } from './assistant.ts';
import { button, errorText, h } from './dom.ts';
import { compactProgress, counted, stepsLabel, type ProgressItem } from './progress.ts';

const INTENT_LABELS: Record<string, string> = {
  'edit-cards': 'Zmiana kart',
  'add-cards': 'Nowe karty',
  'style-reference': 'Grafika referencyjna stylu',
  art: 'Ilustracja karty',
  icons: 'Ikony',
  'template-from-reference': 'Szablon ze zdjęcia',
  'frame-from-description': 'Ramka z opisu',
  unknown: 'Nie rozpoznano',
};

const STAGE_LABELS: Record<string, string> = {
  'deck-edit': 'Edycja talii',
  'image-prompt': 'Opis obrazu',
  'image-gen': 'Generowanie obrazu',
  'image-edit': 'Edycja obrazu',
  vectorize: 'Wektoryzacja ikon',
  'card-read': 'Odczyt karty',
  'template-build': 'Budowa szablonu',
  'template-agent': 'Agent szablonu',
};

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
}

const state: PanelState = { prompt: '', attachments: [], excluded: new Set(), contextKey: '', busy: false, events: [], openGroups: new Set() };
let slot: HTMLElement | null = null;
let context: AssistantContext | null = null;
let source: EventSource | null = null;

/** Tells the header to refresh the spend meter. */
const spendChanged = () => window.dispatchEvent(new Event('cf-spend-changed'));

function currentContext(): { view?: string; deck?: string; card?: string; template?: string } {
  if (!context) return {};
  const c = { view: context.view, deck: context.deck, card: context.currentCard?.() ?? context.card, template: context.template };
  for (const key of state.excluded) delete c[key as 'deck' | 'card' | 'template'];
  return c;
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
  const types: JobEvent['type'][] = ['stage', 'call', 'progress', 'done', 'error', 'end'];
  for (const type of types) {
    es.addEventListener(type, (e) => {
      const event = JSON.parse((e as MessageEvent<string>).data) as JobEvent;
      if (!state.events.some((x) => (x as { seq?: number }).seq === (event as { seq?: number }).seq)) state.events.push(event);
      if (event.type === 'end') void finish(id);
      else redraw();
    });
  }
  es.onerror = () => {
    // The server closed the stream (job over) or the connection broke: ask for the state.
    if (es.readyState === EventSource.CLOSED || state.job?.status !== 'running') void finish(id);
  };
}

async function finish(id: string): Promise<void> {
  if (source) {
    source.close();
    source = null;
  }
  try {
    state.job = await api.job(id);
  } catch (err) {
    state.message = { text: errorText(err), kind: 'error' };
  }
  spendChanged();
  redraw();
}

async function accept(): Promise<void> {
  const job = state.job;
  if (!job) return;
  if (viewIsDirty() && !confirm('Masz niezapisane zmiany w edytorze. Zachowanie wyniku asystenta przeładuje widok i je odrzuci. Kontynuować?')) return;
  try {
    const { files } = await api.accept(job.id);
    reset();
    state.message = { text: `Zachowano: ${files.join(', ')}. „Cofnij ostatnią zmianę” przywraca poprzednią wersję.`, kind: 'ok' };
    context?.refresh();
    redraw();
  } catch (err) {
    setMessage(errorText(err), 'error');
  }
}

async function reject(): Promise<void> {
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
  setMessage('Odrzucono wynik; przestrzeń robocza bez zmian.', 'info');
}

function reset(): void {
  state.plan = undefined;
  state.job = undefined;
  state.events = [];
  state.message = undefined;
  state.openGroups.clear();
}

/* ---------------------------------------------------------------- views */

function chips(): HTMLElement {
  const box = h('div', { class: 'chips', ariaLabel: 'Kontekst' });
  if (!context) return box;
  const entries: [string, string, string | undefined][] = [
    ['deck', 'Talia', context.deck],
    ['card', 'Karta', context.currentCard?.() ?? context.card],
    ['template', 'Szablon', context.template],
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
  const target = [plan.target.deck && `talia ${plan.target.deck}`, plan.target.card && `karta ${plan.target.card}`].filter(Boolean).join(', ');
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

function jobView(job: JobInfo): HTMLElement {
  const box = h('section', { class: 'job', ariaLabel: 'Zadanie' });
  const events = state.events.length ? state.events : job.events;
  // A failed job shows its error below the list, so the list leaves it out.
  const items = compactProgress(events, { hideError: job.status === 'failed' });
  box.append(h('ol', { class: 'progress' }, ...items.map(progressItem).filter((x): x is HTMLElement => x !== null)));
  if (job.status === 'running') {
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
  box.append(h('h3', {}, 'Wynik'));
  for (const s of result.summary) box.append(h('p', {}, s));
  if (result.details.length) box.append(h('ul', { class: 'small' }, ...result.details.map((d) => h('li', {}, d))));
  if (result.warnings.length) box.append(h('ul', { class: 'warn small' }, ...result.warnings.map((d) => h('li', {}, d))));
  box.append(h('p', { class: 'muted small' }, `Koszt: ${money(result.costUsd)}${result.planUsd ? ` · plan Claude ${money(result.planUsd)}` : ''}`));
  if (result.previews.length) {
    box.append(
      h(
        'div',
        { class: 'previews' },
        ...result.previews.map((p) => h('figure', {}, h('img', { src: previewUrl(job.id, p.n), alt: `Podgląd karty ${p.card}`, loading: 'lazy' }), h('figcaption', {}, p.card))),
      ),
    );
  }
  box.append(...(result.files.length ? result.files.map((f) => diffView(job.id, f)) : [h('p', { class: 'muted' }, 'Brak zmian w plikach.')]));
  box.append(h('div', { class: 'row' }, button('Zachowaj', () => accept(), { class: 'primary' }), button('Odrzuć', () => reject())));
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
  if (job) out.push(jobView(job));
  else if (state.plan) out.push(planCard(state.plan));
  return out;
}

/** Installs the panel renderer (main.ts calls this once). */
export function installAssistantPanel(): void {
  setAssistantRenderer((el, ctx) => {
    const key = `${ctx.view}|${ctx.deck ?? ''}|${ctx.card ?? ''}|${ctx.template ?? ''}`;
    if (key !== state.contextKey) {
      state.contextKey = key;
      state.excluded.clear();
    }
    slot = el;
    context = ctx;
    redraw();
  });
}
