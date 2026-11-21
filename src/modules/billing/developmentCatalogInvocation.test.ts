import { describe, expect, it } from 'vitest';
import { parseDevelopmentCatalogInvocation } from './developmentCatalogInvocation';

const options = [
  '--manifest=2026-10-mx-google-3-quarterly-preview-v2',
  '--manifest-sha256=462590281b6a05fa3786f219fe12753de9d6ff4f1ff721214e2739e3686cf968',
  '--confirm=billing-catalog-development',
];
describe('protected development catalog invocation', () => {
  it('accepts the pinned single-quarterly pilot for load and activation', () => {
    for (const action of ['load', 'activate'] as const) {
      expect(parseDevelopmentCatalogInvocation(action, options)).toMatchObject({ pilot: true });
    }
    expect(parseDevelopmentCatalogInvocation('load', []).manifest.version).toBe('2026-09-mx-v1');
    expect(parseDevelopmentCatalogInvocation('activate', ['--confirm=billing-catalog-development']).pilot).toBe(false);
  });
  it.each([options.slice(0, 2), [options[0], options[2]], [...options, options[0]],
    [options[0], '--manifest-sha256=' + '0'.repeat(64), options[2]],
    ['--manifest=unapproved', options[1], options[2]]].map((args) => ({ args })))('rejects missing, duplicate or changed authorization: %j', ({ args }) => {
    expect(() => parseDevelopmentCatalogInvocation('activate', args)).toThrow();
  });
});
