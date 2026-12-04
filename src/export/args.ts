/** Command line of the export CLI (src/export/cli.ts): parsed and validated before the browser starts. */
import { parseArgs } from 'node:util';
import { PAPER, type Paper } from './layout.ts';
import { UsageError, type DeckSnapOptions, type ExportOptions } from './session.ts';

export const USAGE = `usage:
  npm run export -- --deck <id> --format png|tts|pdf [--style <id>|all] [--dpi 300] [--mode trim|bleed]
                    [--max-width 4096] [--paper A4|Letter] [--bleed] [--backs] [--allow-warnings] [--out dir]
  npm run snap   -- --deck <id> [--style <id>|all] [--card <id>|back|back-<key>] [--mode trim|bleed|debug] [--width px] [--out dir]`;

export type CliCommand = { command: 'help' } | { command: 'snap'; options: DeckSnapOptions } | { command: 'export'; options: ExportOptions };

function num(value: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new UsageError(`--${name} must be a number between ${min} and ${max}`);
  return n;
}

function oneOf<T extends string>(value: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`--${name} must be one of ${allowed.join(', ')}`);
  return value as T;
}

/** Parses `export|snap [options]`. Throws UsageError for bad input; unknown options throw parseArgs' TypeError. */
export function parseCli(argv: string[]): CliCommand {
  const [command, ...rest] = argv;
  if (command !== 'export' && command !== 'snap') throw new UsageError(USAGE);
  const { values } = parseArgs({
    args: rest,
    strict: true,
    options: {
      deck: { type: 'string' },
      style: { type: 'string' },
      format: { type: 'string' },
      dpi: { type: 'string' },
      mode: { type: 'string' },
      'max-width': { type: 'string' },
      paper: { type: 'string' },
      bleed: { type: 'boolean', default: false },
      backs: { type: 'boolean', default: false },
      'allow-warnings': { type: 'boolean', default: false },
      card: { type: 'string' },
      width: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return { command: 'help' };
  if (!values.deck) throw new UsageError(`--deck is required\n${USAGE}`);
  const common = { deck: values.deck, style: values.style, out: values.out };

  if (command === 'snap') {
    const mode = oneOf(values.mode, 'mode', ['trim', 'bleed', 'debug'] as const, 'trim');
    const width = values.width === undefined ? undefined : num(values.width, 'width', 0, 40, 4000);
    return { command, options: { ...common, card: values.card, mode, width } };
  }
  const format = oneOf(values.format, 'format', ['png', 'tts', 'pdf'] as const, 'png');
  if (values.format === undefined) throw new UsageError(`--format is required\n${USAGE}`);
  const options: ExportOptions = { ...common, format, dpi: num(values.dpi, 'dpi', 300, 50, 1200), allowWarnings: values['allow-warnings'] };
  if (format === 'png') options.mode = oneOf(values.mode, 'mode', ['trim', 'bleed'] as const, 'bleed');
  else if (format === 'tts') options.maxWidth = num(values['max-width'], 'max-width', 4096, 64, 16384);
  else {
    options.paper = oneOf(values.paper, 'paper', Object.keys(PAPER) as Paper[], 'A4');
    options.bleed = values.bleed;
    options.backs = values.backs;
  }
  return { command, options };
}
