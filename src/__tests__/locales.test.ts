import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES = ['en', 'fr-FR', 'de-DE', 'es-ES', 'pt-BR', 'it-IT'] as const;

const flattenEntries = (
  obj: Record<string, unknown>,
  prefix = '',
): Array<[string, string]> => {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}::${key}` : key;
    if (typeof value === 'string') {
      out.push([fullKey, value]);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      out.push(...flattenEntries(value as Record<string, unknown>, fullKey));
    }
  }
  return out;
};

const extractPlaceholders = (text: string): string[] =>
  Array.from(text.matchAll(/\{(\w+)\}/g), (m) => m[1] ?? '').sort();

describe('locale catalogs', () => {
  const basePath = resolve(process.cwd(), 'locales');
  const enRaw = JSON.parse(readFileSync(resolve(basePath, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const enEntries = new Map(flattenEntries(enRaw));

  it('has extracted strings in en.json', () => {
    expect(enEntries.size).toBeGreaterThan(150);
  });

  for (const locale of LOCALES) {
    it(`has complete keys and matching placeholders in ${locale}.json`, () => {
      const raw = JSON.parse(
        readFileSync(resolve(basePath, `${locale}.json`), 'utf8'),
      ) as Record<string, unknown>;
      const entries = new Map(flattenEntries(raw));

      expect(Array.from(entries.keys()).sort()).toEqual(
        Array.from(enEntries.keys()).sort(),
      );

      for (const [key, enVal] of enEntries.entries()) {
        const translated = entries.get(key);
        expect(translated, `Missing key ${key} in ${locale}`).toBeDefined();
        if (enVal.trim().length > 0) {
          expect(
            translated?.trim().length,
            `Empty translation for ${key} in ${locale}`,
          ).toBeGreaterThan(0);
        }
        expect(
          extractPlaceholders(translated ?? ''),
          `Placeholder mismatch for ${key} in ${locale}`,
        ).toEqual(extractPlaceholders(enVal));
      }
    });
  }
});
