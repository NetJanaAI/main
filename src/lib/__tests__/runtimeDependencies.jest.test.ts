import { execFileSync } from 'child_process';

// .npmrc sets legacy-peer-deps, so a package that is only a peer dependency is never installed.
// A plain Node process, like production, must be able to load what the server imports at boot.
describe('runtime dependencies', () => {
    it.each(['@sentry/node', '@sentry/profiling-node'])('%s loads', (name) => {
        expect(() => execFileSync(process.execPath, ['-e', `require('${name}')`], { stdio: 'pipe' })).not.toThrow();
    }, 60_000);
});
