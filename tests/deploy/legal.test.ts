import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { TERMS_VERSION } from '../../gateway/terms.ts';

const page = (name: string) => readFileSync(join(import.meta.dirname, '../../site', name), 'utf8');

for (const name of ['terms.html', 'privacy.html']) {
  it(`${name} is complete and carries the date people accept in the console`, () => {
    const main = page(name).split('<main')[1]!.split('</main>')[0]!;
    expect(main.match(/\[[^\]]*\]/g), 'blanks left to fill in').toBeNull();
    const date = new Date(`${TERMS_VERSION}T00:00:00Z`).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
    expect(main).toContain(`<b>Effective date:</b> ${date}</p>`);
  });
}
