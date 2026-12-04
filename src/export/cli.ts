/**
 * Export CLI (Node): renders decks with <cf-card> in headless Chromium.
 *
 *   npm run export -- --deck <id> --format png|tts|pdf [--style <id>|all] [options]
 *   npm run snap -- --deck <id> [--style <id>|all] [--card <id>] [--mode trim|bleed|debug] [--width px]
 *
 * A thin wrapper around the render session (src/export/session.ts), which other Node modules
 * can use directly. Output goes to out/<deck>/ (out/<deck>/<style>/ for a deck with styles).
 * See docs/authoring.md ("Exporting").
 */
import { parseCli, USAGE } from './args.ts';
import { ExportFailed, openRenderSession, UsageError } from './session.ts';

async function main(argv: string[]): Promise<number> {
  // Validate options before starting the browser.
  const cli = parseCli(argv);
  if (cli.command === 'help') {
    console.log(USAGE);
    return 0;
  }
  const session = await openRenderSession();
  try {
    if (cli.command === 'snap') await session.snap(cli.options);
    else await session.exportDeck(cli.options);
  } finally {
    await session.close();
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(err.message);
      process.exit(2);
    }
    if (err instanceof ExportFailed) console.error(`export failed: ${err.message}`);
    else if (err instanceof Error && !process.env.CF_DEBUG) {
      // Errors thrown in the page (e.g. invalid YAML) arrive as "page.evaluate: <error>\n    at ...".
      const message = err.message
        .replace(/^page\.\w+: /, '')
        .split('\n')
        .filter((line) => !/^\s+at /.test(line))
        .join('\n');
      console.error(`${message}\n(set CF_DEBUG=1 for the stack trace)`);
    } else console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  },
);
