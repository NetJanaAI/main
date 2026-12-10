import crypto from 'crypto';
import { parseRow } from '../rows';
import { contactsEndpoint, pushContacts } from '../cmfContactPush';

jest.mock('../../cmfConnection', () => ({
    getCmfConfig: async () => ({ apiBaseUrl: 'http://cmf.test', apiKey: 'key', hmacSecret: 'secret', source: 'env' }),
}));

describe('job titles', () => {
    it('keeps designation, title and job title under one field', () => {
        for (const header of ['Designation', 'Title', 'Job Title', 'Position']) {
            const result = parseRow({ Name: 'Asha Rao', Email: 'asha@example.com', [header]: 'Facility Head' });
            expect('contact' in result && result.contact.custom.job_title).toBe('Facility Head');
        }
    });
});

describe('sending contacts to CraftMyFunnel', () => {
    it('uses the contacts address whatever form the saved URL takes', () => {
        for (const base of ['https://a.example', 'https://a.example/', 'https://a.example/api/webhooks/netjana-intel']) {
            expect(contactsEndpoint(base)).toBe('https://a.example/webhooks/netjana-contacts');
        }
    });

    it('signs each batch of 500 and adds up the answers', async () => {
        const calls: { url: string; init: any }[] = [];
        global.fetch = (async (url: string, init: any) => {
            calls.push({ url, init });
            return { status: 200, json: async () => ({ created: JSON.parse(init.body).contacts.length }) };
        }) as any;

        const totals = await pushContacts('org', Array.from({ length: 501 }, (_, i) => ({ id: String(i) })));

        expect(totals).toMatchObject({ sent: 501, created: 501 });
        expect(calls).toHaveLength(2);
        const { headers, body } = calls[0].init;
        const expected = crypto.createHmac('sha256', 'secret')
            .update(`${headers['x-netjana-timestamp']}.${headers['x-netjana-nonce']}.${body}`).digest('hex');
        expect(headers['x-netjana-signature']).toBe(expected);
    });
});
