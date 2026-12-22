export const ALL_SOURCES = ['indiamart', 'gem', 'mca', 'zauba', 'webscrape', 'funding', 'naukri', 'rera', 'parivesh'];

export interface SourceConfigRow {
    source_id: string;
    is_enabled: boolean;
}

// A source is on until the tenant switches it off, so saving one choice never changes the others.
export function enabledSourcesFrom(rows: SourceConfigRow[]): string[] {
    const off = new Set(rows.filter((r) => !r.is_enabled).map((r) => r.source_id));
    return ALL_SOURCES.filter((id) => !off.has(id));
}
