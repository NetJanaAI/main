import { describe, expect, it } from 'vitest';

// A bare fetch() or window.open() to the API carries no sign-in token, so the server answers 401.
const sources = import.meta.glob(['../../**/*.{ts,tsx}', '!../../**/__tests__/**', '!../api.ts'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

describe('API requests', () => {
  it('all go through the helpers in lib/api', () => {
    const offenders = Object.entries(sources)
      .filter(([, code]) => /(^|[^.\w])fetch\(|window\.open\(resolveApiUrl/.test(code))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});
