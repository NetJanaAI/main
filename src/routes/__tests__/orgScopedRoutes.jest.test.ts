// Every statement must name its organisation, or run as the system role, to satisfy row level
// security. A plain query() would silently return nothing once the app stops logging in as the owner.
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SCOPED = [
    'routes/campaigns', 'routes/dlq', 'routes/knowledge', 'routes/leads', 'routes/schedules', 'routes/wiki',
    'core/CraftMyFunnelPusher', 'core/compliance/AuditTrail', 'core/lead-emitter', 'core/router',
    'core/rag/RAGAuditLog', 'core/rag/RAGQueryEngine', 'core/rag/TenantRAGStore', 'lib/ai/token-tracker',
    'standalone/services/CampaignROIAggregator', 'standalone/services/ShareService',
    'workers/influenceMapWorker', 'workers/scrapeWorker',
    // Jobs that span organisations use queryAsSystem.
    'core/rag/VanishProtocol', 'core/tender-watch/matcher', 'lib/canary', 'lib/scheduler', 'workers/decayRescoreWorker',
];

it.each(SCOPED)('%s runs no query without an organisation', (name) => {
    const file = path.join(__dirname, '..', '..', `${name}.ts`);
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const unscoped: string[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && /^(query|db\.query|pool\.(query|connect))$/.test(node.expression.getText(source))) {
            // system_canaries is a process heartbeat with no tenant column.
            if (!node.getText(source).includes('INSERT INTO system_canaries')) unscoped.push(node.getText(source).slice(0, 80));
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    expect(unscoped).toEqual([]);
});
