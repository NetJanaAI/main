// A model's JSON is outside input: these read it strictly before it decides anything or is stored.
const STAGES = ['DECISION', 'CONSIDERATION', 'AWARENESS'];
const TIMELINES = ['IMMEDIATE', 'NEAR_TERM', 'PIPELINE'];
const CONFIDENCE = ['HIGH', 'MEDIUM', 'LOW'];

export const isTrue = (value: unknown) => value === true || String(value).trim().toLowerCase() === 'true';
const isFalse = (value: unknown) => value === false || String(value).trim().toLowerCase() === 'false';

function oneOf(value: unknown, allowed: string[], fallback: string): string {
    const upper = String(value ?? '').trim().toUpperCase();
    return allowed.includes(upper) ? upper : fallback;
}

export function textOr(value: unknown, fallback: string): string {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/** The gate passes only on a clear yes that the model did not itself mark invalid. */
export function passesGate(answer: any): boolean {
    return isTrue(answer?.is_buyer) && !isFalse(answer?.valid);
}

export function readQualification(answer: any, stageFallback: string) {
    return {
        procurement_category: textOr(answer?.procurement_category, 'Unclassified'),
        procurement_timeline: oneOf(answer?.procurement_timeline, TIMELINES, 'PIPELINE'),
        buying_stage: oneOf(answer?.buying_stage, STAGES, stageFallback),
        pain_point: textOr(answer?.pain_point, ''),
        // An answer we cannot read is not a confident one.
        confidence: oneOf(answer?.confidence, CONFIDENCE, 'LOW'),
    };
}
