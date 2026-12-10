// Sends a filtered list of the tenant's contacts to its own CraftMyFunnel workspace.
import crypto from 'crypto';
import { getCmfConfig } from '../cmfConnection';
import { computeCraftMyFunnelSignature } from '../CraftMyFunnelPusher';
import { validateTargetUrl } from '../../middleware/urlValidator';
import { pinnedPost } from '../../lib/pinnedPost';

export const PUSH_BATCH = 500; // what CraftMyFunnel accepts in one request
export const MAX_PUSH = 2000;

export interface PushTotals { sent: number; created: number; filled: number; unchanged: number; doNotContact: number; unusable: number }

export class PushError extends Error {}

export function contactsEndpoint(apiBaseUrl: string): string {
    const base = apiBaseUrl.trim().replace(/\/+$/, '').replace(/(\/api)?\/webhooks\/netjana-intel$/, '');
    return `${base}/webhooks/netjana-contacts`;
}

export async function pushContacts(orgId: string, contacts: object[]): Promise<PushTotals> {
    const config = await getCmfConfig(orgId);
    if (!config) throw new PushError('Connect CraftMyFunnel in Settings before sending contacts.');
    const url = contactsEndpoint(config.apiBaseUrl);

    // A tenant chose this URL: it must be public https, pinned to the address that was checked.
    let address: string | undefined;
    if (config.source === 'tenant') {
        const check = await validateTargetUrl(url);
        if (!check.isValid) throw new PushError(`CraftMyFunnel URL refused: ${check.error}`);
        address = check.resolvedIp;
    }

    const totals: PushTotals = { sent: 0, created: 0, filled: 0, unchanged: 0, doNotContact: 0, unusable: 0 };
    for (let i = 0; i < contacts.length; i += PUSH_BATCH) {
        const batch = contacts.slice(i, i + PUSH_BATCH);
        const body = JSON.stringify({ contacts: batch });
        const timestamp = new Date().toISOString();
        const nonce = crypto.randomUUID();
        const headers = {
            Authorization: `Bearer ${config.apiKey}`,
            'x-api-key': config.apiKey,
            'Content-Type': 'application/json',
            'x-source': 'netjana-intel',
            'x-netjana-timestamp': timestamp,
            'x-netjana-nonce': nonce,
            'x-netjana-signature': computeCraftMyFunnelSignature(config.hmacSecret, timestamp, nonce, body),
        };
        // CraftMyFunnel writes lead by lead, so a full batch takes a while.
        const response = address
            ? await pinnedPost(url, { address, headers, body, timeoutMs: 120_000 })
            : await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(120_000) });
        if (response.status < 200 || response.status >= 300) {
            throw new PushError(`CraftMyFunnel answered ${response.status} after ${totals.sent} contacts were sent.`);
        }
        const result = (await response.json()) as Partial<PushTotals>;
        totals.sent += batch.length;
        for (const key of ['created', 'filled', 'unchanged', 'doNotContact', 'unusable'] as const) totals[key] += result[key] ?? 0;
    }
    return totals;
}
