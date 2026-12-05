/**
 * docker/nginx.conf (no nginx here; the text is checked): `/` redirects to the studio, and
 * what other apps load at runtime (the embed module, its assets, the published library and
 * its index) keeps its headers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CONF = readFileSync(join(import.meta.dirname, '..', 'docker/nginx.conf'), 'utf8');

/** The body of `location <match> { ... }` (nested blocks included). */
function location(match: string): string {
  const head = `location ${match} {`;
  const start = CONF.indexOf(head);
  expect(start, head).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start + head.length - 1; i < CONF.length; i++) {
    if (CONF[i] === '{') depth++;
    else if (CONF[i] === '}' && --depth === 0) return CONF.slice(start + head.length, i);
  }
  throw new Error(`unclosed ${head}`);
}

const CORS = 'add_header Access-Control-Allow-Origin "*" always;';
const NO_CACHE = 'add_header Cache-Control "no-cache" always;';

describe('nginx', () => {
  it('sends the home page to the studio with a relative redirect', () => {
    expect(location('= /')).toMatch(/^\s*return 302 \/studio\/;\s*$/);
    expect(CONF).toMatch(/^\s*absolute_redirect off;$/m);
  });

  it('serves the embed module, its assets and the published library as before', () => {
    const embed = location('/embed/');
    expect(embed).toContain(CORS);
    expect(embed).toContain(NO_CACHE);
    expect(embed).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(location('/assets/')).toContain(CORS);
    const index = location('= /published/index.json');
    expect(index).toContain('alias /var/cache/cf-published/index.json;');
    expect(index).toContain(CORS);
    expect(index).toContain(NO_CACHE);
    const published = location('/published/');
    expect(published).toContain(CORS);
    expect(published).toContain('add_header Content-Security-Policy "sandbox" always;');
  });

  it('serves published game bundles and schemas to engines without a password, always revalidated', () => {
    const json = location(String.raw`~* \.json$`);
    expect(location('/published/')).toContain(String.raw`location ~* \.json$ {`);
    expect(json).toContain(CORS);
    expect(json).toContain(NO_CACHE);
    expect(json).toContain('add_header Content-Security-Policy "sandbox" always;');
    expect(json).not.toContain('default_type');
  });
});
