// Uploads a real (tiny) PDF: a mocked parser would not notice a changed library API.
export {};
const upsertBatch = jest.fn(async (chunks: any[]) => chunks.length);
jest.mock('../../lib/database', () => ({ query: jest.fn(), queryWithOrg: jest.fn() }));
jest.mock('../../core/rag/TenantRAGStore', () => ({ TenantRAGStore: jest.fn(() => ({ upsertBatch })) }));
jest.mock('../../core/rag/RAGQueryEngine', () => ({ RAGQueryEngine: jest.fn() }));

jest.setTimeout(60_000);

function pdfWith(content: string): Buffer {
    const objects = [
        '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
        '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
        `<</Length ${content.length}>>\nstream\n${content}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ];
    let out = '%PDF-1.4\n';
    const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
    const xref = out.length;
    out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    return Buffer.from(`${out}trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`);
}

async function upload(buffer: Buffer) {
    const router = require('../knowledge').default;
    const layer = router.stack.find((l: any) => l.route?.path === '/upload');
    const res: any = { json: jest.fn(), status: jest.fn(() => res) };
    await layer.route.stack[layer.route.stack.length - 1].handle({
        organizationId: '11111111-1111-1111-1111-111111111111', body: {},
        file: { originalname: 'catalogue.pdf', mimetype: 'application/pdf', buffer },
    }, res);
    return res;
}

describe('POST /api/knowledge/upload with a PDF', () => {
    it('stores the text of the document', async () => {
        const res = await upload(pdfWith('BT /F1 18 Tf 20 200 Td (Hello factory catalogue) Tj ET'));
        expect(res.status).not.toHaveBeenCalled();
        expect(upsertBatch.mock.calls[0][0][0].content).toContain('Hello factory catalogue');
    });

    it('says so when the document has no readable text', async () => {
        expect((await upload(pdfWith(''))).status).toHaveBeenCalledWith(422);
    });

    it('says so when the file is not a readable PDF', async () => {
        expect((await upload(Buffer.from('not a pdf'))).status).toHaveBeenCalledWith(422);
    });
});
