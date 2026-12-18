// These routes serve one signed-in organisation, so every statement must carry its ID for row level
// security. A plain query() would silently return nothing once the app stops logging in as the owner.
import fs from 'fs';
import path from 'path';

const SCOPED = ['campaigns', 'dlq', 'knowledge', 'leads', 'schedules', 'wiki'];

it.each(SCOPED)('%s runs no query without an organisation', (name) => {
    const source = fs.readFileSync(path.join(__dirname, '..', `${name}.ts`), 'utf8');
    expect(source.match(/\bdb\.query\(|(?<![.\w])query\(|\bpool\.(query|connect)\(/g)).toBeNull();
});
