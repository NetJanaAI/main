import { enabledSourcesFrom, ALL_SOURCES } from '../enabledSources';

describe('enabledSourcesFrom', () => {
    it('enables every source for a tenant that has never configured any', () => {
        expect(enabledSourcesFrom([])).toEqual(ALL_SOURCES);
    });

    it('leaves a source on until it is switched off', () => {
        const rows = [
            { source_id: 'gem', is_enabled: true },
            { source_id: 'mca', is_enabled: false },
        ];
        expect(enabledSourcesFrom(rows)).toEqual(ALL_SOURCES.filter((s) => s !== 'mca'));
    });

    it('keeps an explicit all-disabled configuration empty', () => {
        const rows = ALL_SOURCES.map((source_id) => ({ source_id, is_enabled: false }));
        expect(enabledSourcesFrom(rows)).toEqual([]);
    });
});
