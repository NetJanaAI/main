import { fetchPublicText, type FetchOptions } from './safeFetch';

export interface RobotsRules {
    /** The raw robots.txt text ('' when there is none). */
    text: string;
    allows(path: string): boolean;
}

const BOT_TOKEN = 'netjanasignalsbot';

interface Rule { allow: boolean; pattern: string; length: number }

function matchesPattern(path: string, pattern: string): boolean {
    const anchored = pattern.endsWith('$');
    const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
    if (!path.startsWith(parts[0])) return false;
    if (anchored && parts.length === 1) return path === parts[0];
    let offset = parts[0].length;
    for (let i = 1; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;
        if (anchored && i === parts.length - 1) {
            const last = path.lastIndexOf(part);
            return last >= offset && last + part.length === path.length;
        }
        const next = path.indexOf(part, offset);
        if (next < 0) return false;
        offset = next + part.length;
    }
    return !anchored || parts[parts.length - 1] === '' || offset === path.length;
}

export function parseRobots(text: string): RobotsRules {
    const groups: { agents: string[]; rules: Rule[] }[] = [];
    let current: { agents: string[]; rules: Rule[] } | null = null;
    let lastWasAgent = false;

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/#.*/, '').trim();
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const field = line.slice(0, idx).trim().toLowerCase();
        const value = line.slice(idx + 1).trim();
        if (field === 'user-agent') {
            if (!current || !lastWasAgent) {
                current = { agents: [], rules: [] };
                groups.push(current);
            }
            current.agents.push(value.toLowerCase());
            lastWasAgent = true;
        } else if ((field === 'allow' || field === 'disallow') && current) {
            lastWasAgent = false;
            if (value) current.rules.push({ allow: field === 'allow', pattern: value, length: value.length });
        } else {
            lastWasAgent = false;
        }
    }

    const own = groups.filter((g) => g.agents.some((a) => a !== '*' && BOT_TOKEN.includes(a)));
    const chosen = own.length ? own : groups.filter((g) => g.agents.includes('*'));
    const rules = chosen.flatMap((g) => g.rules);

    return {
        text,
        allows(path: string) {
            let best: Rule | null = null;
            for (const rule of rules) {
                if (!matchesPattern(path, rule.pattern)) continue;
                if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) best = rule;
            }
            return best ? best.allow : true;
        },
    };
}

/**
 * robots.txt for an origin. Missing (4xx) means everything is allowed; a server error or an
 * unreachable file means we do not crawl that site this time.
 */
export async function loadRobots(origin: string, options: FetchOptions = {}): Promise<RobotsRules> {
    let res;
    try {
        res = await fetchPublicText(`${origin}/robots.txt`, options);
    } catch (e: any) {
        throw new Error(`robots.txt unavailable: ${e.message}`);
    }
    if (res.status >= 500) throw new Error(`robots.txt unavailable: HTTP ${res.status}`);
    if (res.status >= 400) return parseRobots('');
    return parseRobots(res.body);
}
