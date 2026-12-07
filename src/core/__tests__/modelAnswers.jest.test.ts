import { passesGate, readQualification } from '../model-answers';

describe('reading model answers', () => {
    it('passes the gate only on a clear, valid yes', () => {
        expect(passesGate({ is_buyer: true, valid: true })).toBe(true);
        expect(passesGate({ is_buyer: 'TRUE' })).toBe(true);
        for (const answer of [{ is_buyer: 'false' }, { is_buyer: true, valid: false }, { is_buyer: true, valid: 'False' }, { is_buyer: 1 }, null]) {
            expect(passesGate(answer)).toBe(false);
        }
    });

    it('normalises the qualifier enums and treats the unreadable as low confidence', () => {
        expect(readQualification({ confidence: 'low', buying_stage: 'decision', procurement_timeline: 'immediate' }, 'AWARENESS'))
            .toMatchObject({ confidence: 'LOW', buying_stage: 'DECISION', procurement_timeline: 'IMMEDIATE' });
        expect(readQualification({ confidence: 0.9, buying_stage: 'soon', procurement_category: { a: 1 } }, 'AWARENESS'))
            .toEqual({ confidence: 'LOW', buying_stage: 'AWARENESS', procurement_timeline: 'PIPELINE', procurement_category: 'Unclassified', pain_point: '' });
    });
});
