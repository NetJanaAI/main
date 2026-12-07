import fs from 'fs';
import path from 'path';

// Failed jobs used to be kept forever, so Redis grew without limit.
describe('queue retention', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'queue.ts'), 'utf8');

    it('never keeps failed jobs unbounded', () => {
        expect(source).not.toMatch(/removeOnFail:\s*false/);
    });

    it('bounds failed jobs by age and count', () => {
        expect(source).toMatch(/FAILED_JOB_RETENTION\s*=\s*\{\s*age:[^}]*count:/);
    });
});
