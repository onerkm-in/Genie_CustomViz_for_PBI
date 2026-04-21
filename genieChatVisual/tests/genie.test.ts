/**
 * genie.test.ts
 *
 * Unit tests for genieChatVisual/src/genie.ts.
 *
 * XHR strategy: vitest runs in jsdom which provides a real XMLHttpRequest.
 * We stub it with vi.stubGlobal so individual tests control the network responses
 * without ever touching the real network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GenieClient, type GenieConfig } from '../src/genie';

// ── XHR mock factory ──────────────────────────────────────────────────────────

type XHRHandler = (status: number, body: any, isError?: boolean) => void;

/** Creates a controllable XHR mock. Returns the class + a trigger function. */
function makeMockXHR() {
    let lastInstance: any = null;

    class MockXHR {
        method = '';
        url = '';
        headers: Record<string, string> = {};
        body: string | null = null;
        timeout = 0;
        status = 200;
        responseText = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        ontimeout: (() => void) | null = null;

        open(method: string, url: string) {
            this.method = method;
            this.url = url;
            lastInstance = this;
        }
        setRequestHeader(name: string, value: string) {
            this.headers[name] = value;
        }
        send(body: string | null) {
            this.body = body;
            lastInstance = this;
        }
    }

    const trigger: XHRHandler = (status, body, isError = false) => {
        if (!lastInstance) throw new Error('No XHR instance — did you call a method?');
        if (isError) {
            lastInstance.onerror?.();
        } else {
            lastInstance.status = status;
            lastInstance.responseText = typeof body === 'string' ? body : JSON.stringify(body);
            lastInstance.onload?.();
        }
    };

    return { MockXHR, trigger, getInstance: () => lastInstance };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeClient(overrides: Partial<GenieConfig> = {}): GenieClient {
    return new GenieClient({
        host: 'https://workspace.azuredatabricks.net',
        token: 'dapi-test-token',
        spaceId: 'space-abc123',
        ...overrides,
    });
}

function makeProxyClient(overrides: Partial<GenieConfig> = {}): GenieClient {
    return new GenieClient({
        host: 'https://workspace.azuredatabricks.net',
        apiBaseUrl: 'http://localhost:8787',
        assistantProfile: 'default',
        token: '',
        spaceId: '',
        ...overrides,
    });
}

// ── GenieClient constructor — URL normalisation ───────────────────────────────
describe('GenieClient constructor — URL normalisation', () => {
    it('strips trailing slash from host', () => {
        const client = makeClient({ host: 'https://ws.azuredatabricks.net/' });
        // Access private via cast for white-box verification
        expect((client as any).host).toBe('https://ws.azuredatabricks.net');
    });

    it('strips trailing slash from apiBaseUrl', () => {
        const client = makeProxyClient({ apiBaseUrl: 'http://localhost:8787/' });
        expect((client as any).apiBaseUrl).toBe('http://localhost:8787');
    });

    it('trims whitespace from assistantProfile', () => {
        const client = makeProxyClient({ assistantProfile: '  analytics  ' });
        expect((client as any).assistantProfile).toBe('analytics');
    });

    it('trims whitespace from spaceId', () => {
        const client = makeClient({ spaceId: '  space-001  ' });
        expect((client as any).spaceId).toBe('space-001');
    });

    it('defaults userMode to "manager" when not provided', () => {
        const client = makeClient();
        expect((client as any).userMode).toBe('manager');
    });

    it('accepts a custom userMode', () => {
        const client = makeClient({ userMode: 'executive' });
        expect((client as any).userMode).toBe('executive');
    });

    it('isProxyMode returns false when no apiBaseUrl', () => {
        const client = makeClient();
        expect((client as any).isProxyMode()).toBe(false);
    });

    it('isProxyMode returns true when apiBaseUrl is set', () => {
        const client = makeProxyClient();
        expect((client as any).isProxyMode()).toBe(true);
    });
});

// ── URL building ──────────────────────────────────────────────────────────────
describe('GenieClient URL building', () => {
    it('genieBaseUrl uses host in direct mode', () => {
        const client = makeClient({ host: 'https://ws.azuredatabricks.net', spaceId: 'S1' });
        expect((client as any).genieBaseUrl())
            .toBe('https://ws.azuredatabricks.net/api/2.0/genie/spaces/S1');
    });

    it('genieBaseUrl uses apiBaseUrl in proxy mode', () => {
        const client = makeProxyClient({ host: 'https://ws.azuredatabricks.net', apiBaseUrl: 'http://localhost:8787', spaceId: 'S1' });
        expect((client as any).genieBaseUrl())
            .toBe('http://localhost:8787/api/2.0/genie/spaces/S1');
    });

    it('assistantBaseUrl uses apiBaseUrl', () => {
        const client = makeProxyClient({ apiBaseUrl: 'http://localhost:8787' });
        expect((client as any).assistantBaseUrl())
            .toBe('http://localhost:8787/assistant');
    });
});

// ── parseConversationResult (private) ────────────────────────────────────────
describe('parseConversationResult', () => {
    const client = makeClient();

    it('extracts conversationId from conversation_id field', () => {
        const result = (client as any).parseConversationResult({ conversation_id: 'c-001', message_id: 'm-001' });
        expect(result.conversationId).toBe('c-001');
    });

    it('falls back to conversation.id when conversation_id missing', () => {
        const result = (client as any).parseConversationResult({ conversation: { id: 'c-002' }, id: 'm-002' });
        expect(result.conversationId).toBe('c-002');
    });

    it('extracts messageId from message_id field', () => {
        const result = (client as any).parseConversationResult({ conversation_id: 'c', message_id: 'm-003' });
        expect(result.messageId).toBe('m-003');
    });

    it('falls back to message.id for messageId', () => {
        const result = (client as any).parseConversationResult({ conversation_id: 'c', message: { id: 'm-004' } });
        expect(result.messageId).toBe('m-004');
    });

    it('falls back to id for messageId', () => {
        const result = (client as any).parseConversationResult({ conversation_id: 'c', id: 'm-005' });
        expect(result.messageId).toBe('m-005');
    });

    it('returns empty strings when all id fields missing', () => {
        const result = (client as any).parseConversationResult({});
        expect(result.conversationId).toBe('');
        expect(result.messageId).toBe('');
    });

    it('extracts route from assistant_meta', () => {
        const result = (client as any).parseConversationResult({
            conversation_id: 'c', message_id: 'm',
            assistant_meta: { routeLabel: 'sales-route', source: 'router' }
        });
        expect(result.route?.routeLabel).toBe('sales-route');
        expect(result.route?.source).toBe('router');
    });

    it('returns undefined route when no meta', () => {
        const result = (client as any).parseConversationResult({ conversation_id: 'c', message_id: 'm' });
        expect(result.route).toBeUndefined();
    });
});

// ── parseMessage (private) ────────────────────────────────────────────────────
describe('parseMessage', () => {
    const client = makeClient();

    it('extracts content from attachments[].text.content', () => {
        const data = {
            id: 'msg-1', status: 'COMPLETED',
            attachments: [{ text: { content: 'Sales are up 12%.' } }]
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.content).toBe('Sales are up 12%.');
    });

    it('extracts sqlQuery from attachments[].query.query', () => {
        const data = {
            id: 'msg-1', status: 'COMPLETED',
            attachments: [{ query: { query: 'SELECT * FROM orders' } }]
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.sqlQuery).toBe('SELECT * FROM orders');
    });

    it('extracts queryResult from attachments[].query.result', () => {
        const data = {
            id: 'msg-1', status: 'COMPLETED',
            attachments: [{
                query: {
                    query: 'SELECT region, sales FROM t',
                    result: {
                        columns: [{ name: 'region' }, { name: 'sales' }],
                        data_table: [['West', 100], ['East', 200]]
                    }
                }
            }]
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.queryResult).toBeDefined();
        expect(msg.queryResult!.columns).toEqual(['region', 'sales']);
        expect(msg.queryResult!.rows).toEqual([['West', 100], ['East', 200]]);
    });

    it('falls back to top-level content field', () => {
        const data = { id: 'msg-2', status: 'COMPLETED', content: 'Fallback answer.' };
        const msg = (client as any).parseMessage(data);
        expect(msg.content).toBe('Fallback answer.');
    });

    it('falls back to top-level query_result', () => {
        const data = {
            id: 'msg-3', status: 'COMPLETED',
            query_result: { columns: ['a', 'b'], rows: [[1, 2]] }
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.queryResult!.columns).toEqual(['a', 'b']);
        expect(msg.queryResult!.rows).toEqual([[1, 2]]);
    });

    it('falls back to top-level sql_query', () => {
        const data = { id: 'msg-4', status: 'COMPLETED', sql_query: 'SELECT 1' };
        const msg = (client as any).parseMessage(data);
        expect(msg.sqlQuery).toBe('SELECT 1');
    });

    it('sets error field when status is FAILED', () => {
        const data = { id: 'msg-5', status: 'FAILED', error: 'Table not found.' };
        const msg = (client as any).parseMessage(data);
        expect(msg.error).toBe('Table not found.');
    });

    it('uses default error text when error field missing but FAILED', () => {
        const data = { id: 'msg-6', status: 'FAILED' };
        const msg = (client as any).parseMessage(data);
        expect(msg.error).toBeTruthy();
    });

    it('extracts trace from assistant_meta.trace', () => {
        const data = {
            id: 'msg-7', status: 'COMPLETED',
            assistant_meta: { trace: ['step1', 'step2'] }
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.trace).toEqual(['step1', 'step2']);
    });

    it('extracts suggestedActions from top-level field', () => {
        const data = {
            id: 'msg-8', status: 'COMPLETED',
            suggested_actions: [{ id: 'a1', label: 'Drill down', kind: 'ask' }]
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.suggestedActions).toHaveLength(1);
        expect(msg.suggestedActions![0].id).toBe('a1');
    });

    it('handles empty attachments array', () => {
        const data = { id: 'msg-9', status: 'COMPLETED', attachments: [] };
        const msg = (client as any).parseMessage(data);
        expect(msg.content).toBeUndefined();
        expect(msg.sqlQuery).toBeUndefined();
    });

    it('handles column names as strings (not objects) in query result columns', () => {
        const data = {
            id: 'msg-10', status: 'COMPLETED',
            attachments: [{
                query: {
                    query: 'SELECT region FROM t',
                    result: {
                        columns: ['region', 'sales'],  // plain strings
                        data_table: [['West', 100]]
                    }
                }
            }]
        };
        const msg = (client as any).parseMessage(data);
        expect(msg.queryResult!.columns).toEqual(['region', 'sales']);
    });
});

// ── testConnection — direct mode ──────────────────────────────────────────────
describe('testConnection — direct mode', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('returns ok:true when Databricks responds 200', async () => {
        const client = makeClient();
        const promise = client.testConnection();
        mock.trigger(200, { conversations: [{ id: 'c1' }, { id: 'c2' }] });
        const result = await promise;
        expect(result.ok).toBe(true);
        expect(result.detail).toContain('2 existing conversation');
    });

    it('returns ok:true for empty conversations list', async () => {
        const client = makeClient();
        const promise = client.testConnection();
        mock.trigger(200, { conversations: [] });
        const result = await promise;
        expect(result.ok).toBe(true);
        expect(result.detail).toContain('0 existing conversation');
    });

    it('returns ok:false on HTTP 401', async () => {
        const client = makeClient();
        const promise = client.testConnection();
        mock.trigger(401, 'Unauthorized');
        const result = await promise;
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('401');
    });

    it('returns ok:false on network error (onerror)', async () => {
        const client = makeClient();
        const promise = client.testConnection();
        mock.trigger(0, null, true); // isError=true → calls onerror
        const result = await promise;
        expect(result.ok).toBe(false);
        expect(result.detail).toMatch(/WebAccess|blocked|CORS/i);
    });

    it('sends Authorization header with Bearer token', async () => {
        const client = makeClient({ token: 'my-secret-pat' });
        client.testConnection();
        const instance = mock.getInstance();
        expect(instance.headers['Authorization']).toBe('Bearer my-secret-pat');
    });

    it('does NOT send Authorization header when token is empty', async () => {
        const client = makeClient({ token: '' });
        client.testConnection();
        const instance = mock.getInstance();
        expect(instance.headers['Authorization']).toBeUndefined();
    });
});

// ── testConnection — proxy mode ───────────────────────────────────────────────
describe('testConnection — proxy mode', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('calls /assistant/capabilities endpoint in proxy mode', async () => {
        const client = makeProxyClient({ assistantProfile: 'analytics' });
        client.testConnection();
        const instance = mock.getInstance();
        expect(instance.url).toContain('/assistant/capabilities');
        expect(instance.url).toContain('assistantProfile=analytics');
    });

    it('sets X-Genie-Target-Host header when proxy mode + host set', async () => {
        const client = makeProxyClient({ host: 'https://ws.azuredatabricks.net' });
        client.testConnection();
        const instance = mock.getInstance();
        expect(instance.headers['X-Genie-Target-Host']).toBe('https://ws.azuredatabricks.net');
    });

    it('returns ok:true with assistantProfile in detail', async () => {
        const client = makeProxyClient({ assistantProfile: 'analytics' });
        const promise = client.testConnection();
        mock.trigger(200, { assistantProfile: 'analytics', ok: true });
        const result = await promise;
        expect(result.ok).toBe(true);
        expect(result.detail).toContain('analytics');
    });
});

// ── startConversation ─────────────────────────────────────────────────────────
describe('startConversation — direct mode', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('POSTs to /start-conversation with content', async () => {
        const client = makeClient({ spaceId: 'S1' });
        const promise = client.startConversation('What is revenue?');
        const instance = mock.getInstance();
        expect(instance.method).toBe('POST');
        expect(instance.url).toContain('/start-conversation');
        const sent = JSON.parse(instance.body!);
        expect(sent.content).toBe('What is revenue?');
        mock.trigger(200, { conversation_id: 'c1', message_id: 'm1' });
        const result = await promise;
        expect(result.conversationId).toBe('c1');
        expect(result.messageId).toBe('m1');
    });

    it('returns empty IDs on malformed response', async () => {
        const client = makeClient();
        const promise = client.startConversation('Hello?');
        mock.trigger(200, {});
        const result = await promise;
        expect(result.conversationId).toBe('');
        expect(result.messageId).toBe('');
    });
});

describe('startConversation — proxy mode', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('POSTs to /assistant/conversations/start', async () => {
        const client = makeProxyClient({ assistantProfile: 'default' });
        const promise = client.startConversation('What is profit?', { intent: 'performance' });
        const instance = mock.getInstance();
        expect(instance.url).toContain('/assistant/conversations/start');
        const sent = JSON.parse(instance.body!);
        expect(sent.content).toBe('What is profit?');
        expect(sent.intent).toBe('performance');
        expect(sent.assistantProfile).toBe('default');
        mock.trigger(200, { conversation_id: 'c2', message_id: 'm2' });
        const result = await promise;
        expect(result.conversationId).toBe('c2');
    });
});

// ── sendMessage ───────────────────────────────────────────────────────────────
describe('sendMessage — direct mode', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('POSTs to /conversations/:id/messages with content', async () => {
        const client = makeClient({ spaceId: 'S1' });
        const promise = client.sendMessage('conv-001', 'Follow-up question');
        const instance = mock.getInstance();
        expect(instance.url).toContain('/conversations/conv-001/messages');
        const sent = JSON.parse(instance.body!);
        expect(sent.content).toBe('Follow-up question');
        mock.trigger(200, { conversation_id: 'conv-001', message_id: 'm2' });
        const result = await promise;
        expect(result.conversationId).toBe('conv-001');
        expect(result.messageId).toBe('m2');
    });
});

// ── submitFeedback ────────────────────────────────────────────────────────────
describe('submitFeedback', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('returns false in direct mode (no apiBaseUrl)', async () => {
        const client = makeClient();
        const result = await client.submitFeedback({ rating: 'up' });
        expect(result).toBe(false);
    });

    it('POSTs to /feedback and returns true in proxy mode', async () => {
        const client = makeProxyClient();
        const promise = client.submitFeedback({ rating: 'down', comment: 'Wrong answer' });
        const instance = mock.getInstance();
        expect(instance.url).toContain('/feedback');
        const sent = JSON.parse(instance.body!);
        expect(sent.rating).toBe('down');
        mock.trigger(200, { ok: true });
        const result = await promise;
        expect(result).toBe(true);
    });
});

// ── XHR error handling ────────────────────────────────────────────────────────
describe('request — error handling', () => {
    let mock: ReturnType<typeof makeMockXHR>;

    beforeEach(() => {
        mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('rejects with descriptive message on HTTP 500', async () => {
        const client = makeClient();
        const promise = client.testConnection();
        mock.trigger(500, 'Internal Server Error');
        const result = await promise;
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('500');
    });

    it('rejects with network-blocked message on onerror', async () => {
        const client = makeClient();
        const promise = client.testConnection();
        mock.trigger(0, null, true);
        const result = await promise;
        expect(result.detail).toMatch(/Power BI Desktop blocked|WebAccess/i);
    });

    it('handles non-JSON response gracefully (returns { raw })', async () => {
        const client = makeClient();
        // startConversation will resolve with parseConversationResult on { raw }
        const promise = client.startConversation('test?');
        const instance = mock.getInstance();
        instance.status = 200;
        instance.responseText = 'not json at all';
        instance.onload?.();
        const result = await promise;
        // parseConversationResult({raw:'...'}) → empty IDs, no crash
        expect(result.conversationId).toBe('');
    });
});

// ── waitForMessageWithProgress — timeout guard ────────────────────────────────
describe('waitForMessageWithProgress — timeout', () => {
    it('throws after max attempts exceeded', async () => {
        const mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);

        // Use fake timers so the 200 * 1500ms sleep collapses to microseconds
        vi.useFakeTimers();

        const client = makeClient({ spaceId: 'S1' });
        const pollPromise = client.waitForMessageWithProgress('c1', 'm1');

        // Each iteration sleeps 1500ms then does an XHR.
        // Advance time enough for all 200 iterations to complete, responding
        // with EXECUTING_QUERY each time (non-terminal) to trigger the timeout.
        for (let i = 0; i < 200; i++) {
            await vi.advanceTimersByTimeAsync(1500);
            mock.trigger(200, { id: 'm1', status: 'EXECUTING_QUERY' });
        }

        await expect(pollPromise).rejects.toThrow(/timed out/i);

        vi.useRealTimers();
        vi.unstubAllGlobals();
    }, 15000);

    it('resolves immediately on first COMPLETED poll', async () => {
        const mock = makeMockXHR();
        vi.stubGlobal('XMLHttpRequest', mock.MockXHR);
        vi.useFakeTimers();

        const client = makeClient({ spaceId: 'S1' });
        const pollPromise = client.waitForMessageWithProgress('c1', 'm1');

        await vi.advanceTimersByTimeAsync(1500);
        mock.trigger(200, { id: 'm1', status: 'COMPLETED', content: 'Done!' });

        const msg = await pollPromise;
        expect(msg.status).toBe('COMPLETED');
        expect(msg.content).toBe('Done!');

        vi.useRealTimers();
        vi.unstubAllGlobals();
    });
});
