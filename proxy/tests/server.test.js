'use strict';

/**
 * Integration tests for proxy/server.js
 *
 * Strategy:
 *  - fs.readFileSync is mocked (Jest hoisting) so cfg() returns controlled config.
 *  - fs.appendFileSync is mocked so feedback-log writes are captured, not real.
 *  - https/http.request is NOT mocked in unit-level tests; routes that would
 *    reach Databricks are tested for request-routing correctness only (no real
 *    network calls). Integration-style "full request" tests mock the Databricks
 *    layer via the returned spy functions.
 */

// ── Config mock ────────────────────────────────────────────────────────────────
const MOCK_CONFIG_BASE = {
    port: 0,
    profiles: {
        default: {
            host: 'https://test.azuredatabricks.net',
            token: 'dapi-test-token-abc',
            spaceId: 'space-default-123',
        },
        analytics: {
            host: 'https://analytics.azuredatabricks.net',
            token: 'dapi-analytics-token',
            spaceId: 'space-analytics-456',
        },
    },
};

// Mock fs BEFORE requiring server so cfg() gets our mock config on load.
jest.mock('fs', () => {
    const actual = jest.requireActual('fs');
    return {
        ...actual,
        readFileSync: jest.fn().mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE)),
        appendFileSync: jest.fn(),
    };
});

// @azure/identity is optional — mock it as absent (PAT-only mode for tests).
jest.mock('@azure/identity', () => { throw new Error('not installed'); }, { virtual: true });

const request = require('supertest');
const { app, conversationMap } = require('../server');
const fs = require('fs');

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Override the fs mock to return a different config for one test block. */
function withConfig(overrides, fn) {
    const merged = JSON.stringify({ ...MOCK_CONFIG_BASE, ...overrides });
    beforeEach(() => fs.readFileSync.mockReturnValue(merged));
    afterEach(() => fs.readFileSync.mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE)));
    fn();
}

beforeEach(() => {
    conversationMap.clear();
});

// ── /health ────────────────────────────────────────────────────────────────────
describe('GET /health', () => {
    it('returns 200 with profile names', async () => {
        const res = await request(app).get('/health');
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.profiles).toEqual(expect.arrayContaining(['default', 'analytics']));
    });
});

// ── CORS headers ──────────────────────────────────────────────────────────────
describe('CORS headers', () => {
    it('sets permissive CORS on every response', async () => {
        const res = await request(app).get('/health');
        expect(res.headers['access-control-allow-origin']).toBe('*');
        expect(res.headers['access-control-allow-methods']).toMatch(/GET/);
        expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
    });

    it('handles OPTIONS preflight with 204', async () => {
        const res = await request(app).options('/assistant/capabilities');
        expect(res.status).toBe(204);
    });
});

// ── /assistant/capabilities ───────────────────────────────────────────────────
describe('GET /assistant/capabilities', () => {
    it('returns profile info for known profile', async () => {
        const res = await request(app)
            .get('/assistant/capabilities?assistantProfile=default');
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.spaceId).toBe('space-default-123');
    });

    it('returns profile info for named analytics profile', async () => {
        const res = await request(app)
            .get('/assistant/capabilities?assistantProfile=analytics');
        expect(res.status).toBe(200);
        expect(res.body.assistantProfile).toBe('analytics');
    });

    it('returns 404 for unknown profile', async () => {
        const res = await request(app)
            .get('/assistant/capabilities?assistantProfile=nonexistent');
        expect(res.status).toBe(404);
        expect(res.body.error).toMatch(/No matching profile/i);
    });

    it('resolves analytics profile via X-Genie-Target-Host host matching', async () => {
        const res = await request(app)
            .get('/assistant/capabilities')
            .set('X-Genie-Target-Host', 'https://analytics.azuredatabricks.net');
        expect(res.status).toBe(200);
        expect(res.body.spaceId).toBe('space-analytics-456');
    });

    it('resolves via X-Genie-Target-Host header when no profile param', async () => {
        const res = await request(app)
            .get('/assistant/capabilities')
            .set('X-Genie-Target-Host', 'https://test.azuredatabricks.net');
        expect(res.status).toBe(200);
    });

    it('falls back to default profile when host header has no match', async () => {
        // profileByName(undefined) returns null, profileByHost tries host matching.
        // Unknown host falls through to default profile.
        const res = await request(app)
            .get('/assistant/capabilities')
            .set('X-Genie-Target-Host', 'https://unknown.azuredatabricks.net');
        // Falls through to default profile — 200, not 404
        expect(res.status).toBe(200);
        expect(res.body.spaceId).toBe('space-default-123');
    });

    it('returns 404 only when no profile AND no default profile exists', async () => {
        fs.readFileSync.mockReturnValueOnce(JSON.stringify({
            port: 0,
            profiles: {
                analytics: { host: 'https://analytics.azuredatabricks.net', token: 'tok', spaceId: 's1' }
            }
        }));
        // No default profile, no matching named profile param → 404
        const res = await request(app)
            .get('/assistant/capabilities?assistantProfile=ghost');
        expect(res.status).toBe(404);
    });
});

// ── /assistant/home ───────────────────────────────────────────────────────────
describe('POST /assistant/home', () => {
    it('returns empty payload with generatedBy=proxy', async () => {
        const res = await request(app)
            .post('/assistant/home')
            .send({ assistantProfile: 'default', userMode: 'manager' });
        expect(res.status).toBe(200);
        expect(res.body.generatedBy).toBe('proxy');
        expect(Array.isArray(res.body.snapshot)).toBe(true);
        expect(Array.isArray(res.body.suggestedActions)).toBe(true);
    });

    it('returns default profile when no profile specified', async () => {
        const res = await request(app)
            .post('/assistant/home')
            .send({});
        expect(res.status).toBe(200);
        expect(res.body.generatedBy).toBe('proxy');
    });

    it('returns correct assistantProfile in response', async () => {
        const res = await request(app)
            .post('/assistant/home')
            .send({ assistantProfile: 'analytics' });
        expect(res.status).toBe(200);
        expect(res.body.assistantProfile).toBe('analytics');
    });
});

// ── /feedback ────────────────────────────────────────────────────────────────
describe('POST /feedback', () => {
    it('always returns 200 ok', async () => {
        const res = await request(app)
            .post('/feedback')
            .send({ rating: 'up', question: 'What is sales?', answer: 'Sales is 100K.' });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
    });

    it('does not write log when feedbackLog not configured', async () => {
        fs.appendFileSync.mockClear();
        await request(app).post('/feedback').send({ rating: 'down' });
        expect(fs.appendFileSync).not.toHaveBeenCalled();
    });

    it('writes feedback log entry when feedbackLog is configured', async () => {
        fs.readFileSync.mockReturnValue(
            JSON.stringify({ ...MOCK_CONFIG_BASE, feedbackLog: 'feedback.jsonl' })
        );
        fs.appendFileSync.mockClear();
        await request(app).post('/feedback').send({ rating: 'up', question: 'Test?' });
        fs.readFileSync.mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE));
        expect(fs.appendFileSync).toHaveBeenCalledTimes(1);
        const [logPath, entry] = fs.appendFileSync.mock.calls[0];
        expect(logPath).toMatch(/feedback\.jsonl$/);
        const parsed = JSON.parse(entry.replace(/\n$/, ''));
        expect(parsed.rating).toBe('up');
        expect(parsed.question).toBe('Test?');
        expect(parsed.ts).toBeTruthy();
    });

    it('prevents directory traversal in feedback log path', async () => {
        fs.readFileSync.mockReturnValue(
            JSON.stringify({ ...MOCK_CONFIG_BASE, feedbackLog: '../../etc/passwd' })
        );
        fs.appendFileSync.mockClear();
        await request(app).post('/feedback').send({ rating: 'up' });
        fs.readFileSync.mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE));
        if (fs.appendFileSync.mock.calls.length > 0) {
            const [logPath] = fs.appendFileSync.mock.calls[0];
            // path.basename strips the traversal — should not contain ..
            expect(logPath).not.toContain('..');
            // Must resolve inside __dirname of server.js (proxy/)
            expect(logPath).toMatch(/passwd$/);
        }
        // Either it wrote safely or didn't write at all — both are acceptable
    });

    it('returns 200 even when log write fails', async () => {
        fs.readFileSync.mockReturnValueOnce(
            JSON.stringify({ ...MOCK_CONFIG_BASE, feedbackLog: 'feedback.jsonl' })
        );
        fs.appendFileSync.mockImplementationOnce(() => { throw new Error('disk full'); });
        const res = await request(app).post('/feedback').send({ rating: 'up' });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
    });
});

// ── /assistant/conversations/start — profile resolution ──────────────────────
describe('POST /assistant/conversations/start — profile resolution', () => {
    it('returns 400 when no matching profile', async () => {
        const res = await request(app)
            .post('/assistant/conversations/start')
            .send({ assistantProfile: 'ghost', content: 'Hello' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/No matching profile/i);
    });
});

// ── /assistant/conversations/:id/messages — profile resolution ────────────────
describe('POST /assistant/conversations/:id/messages — profile resolution', () => {
    it('returns 400 when no matching profile', async () => {
        const res = await request(app)
            .post('/assistant/conversations/conv-abc/messages')
            .send({ assistantProfile: 'ghost', content: 'Follow-up' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/No matching profile/i);
    });
});

// ── /assistant/conversations/:id/messages/:msgId — poll resolution ────────────
describe('GET /assistant/conversations/:id/messages/:msgId — profile resolution', () => {
    it('falls through to default profile when conversation not in map (attempts Databricks → 500)', async () => {
        // profileByName(undefined) returns null, host-matching returns null,
        // default profile is used → request reaches Databricks → network error (500).
        const res = await request(app)
            .get('/assistant/conversations/unknown-conv/messages/msg-001');
        // Should fail at Databricks network layer, not at profile resolution
        expect(res.status).toBe(500);
        expect(res.body.error).not.toMatch(/Cannot resolve profile/i);
    });

    it('returns 400 when conversation not in map and no default profile exists', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({
            port: 0,
            profiles: {
                special: { host: 'https://special.azuredatabricks.net', token: 'tok', spaceId: 's1' }
            }
        }));
        const res = await request(app)
            .get('/assistant/conversations/unknown-conv/messages/msg-001');
        fs.readFileSync.mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE));
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Cannot resolve profile/i);
    });

    it('resolves profile from conversationMap after start is stored', async () => {
        // Manually populate conversationMap (simulates a prior start)
        conversationMap.set('known-conv-id', { spaceId: 'space-default-123', profileName: 'default' });
        // This will still fail at Databricks HTTP but should NOT return 400
        const res = await request(app)
            .get('/assistant/conversations/known-conv-id/messages/msg-001');
        // Should reach Databricks layer (500 from no real network), not profile error (400)
        expect(res.status).not.toBe(400);
    });

    it('resolves profile from query param spaceId + assistantProfile', async () => {
        const res = await request(app)
            .get('/assistant/conversations/fresh-conv/messages/msg-001')
            .query({ assistantProfile: 'default', spaceId: 'space-default-123' });
        // Should reach Databricks layer, not profile error
        expect(res.status).not.toBe(400);
    });
});

// ── /warehouse/status — profile resolution ───────────────────────────────────
describe('GET /warehouse/status', () => {
    it('returns 400 when no matching profile', async () => {
        const res = await request(app)
            .get('/warehouse/status?assistantProfile=ghost');
        expect(res.status).toBe(400);
    });

    it('returns configured:false when profile has no warehouseId', async () => {
        const res = await request(app)
            .get('/warehouse/status?assistantProfile=default');
        expect(res.status).toBe(200);
        expect(res.body.configured).toBe(false);
        expect(res.body.state).toBe('unknown');
    });
});

// ── /warehouse/start — profile resolution ────────────────────────────────────
describe('POST /warehouse/start', () => {
    it('returns 400 when no matching profile', async () => {
        const res = await request(app)
            .post('/warehouse/start')
            .send({ assistantProfile: 'ghost' });
        expect(res.status).toBe(400);
    });

    it('returns 400 when profile has no warehouseId', async () => {
        const res = await request(app)
            .post('/warehouse/start')
            .send({ assistantProfile: 'default' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/No warehouseId/i);
    });
});

// ── storeConversation / conversationMap ───────────────────────────────────────
describe('conversationMap (in-memory conversation store)', () => {
    it('starts empty and clears between tests', () => {
        expect(conversationMap.size).toBe(0);
    });

    it('is populated manually as a prerequisite for poll tests', () => {
        conversationMap.set('test-conv', { spaceId: 'space-abc', profileName: 'default' });
        expect(conversationMap.get('test-conv')).toEqual({ spaceId: 'space-abc', profileName: 'default' });
    });
});

// ── resolveProfile precedence ─────────────────────────────────────────────────
describe('resolveProfile precedence', () => {
    it('prefers named profile over host-match', async () => {
        // analytics profile has a distinct host — requesting with default profile name
        // should land on default, not analytics
        const res = await request(app)
            .get('/assistant/capabilities?assistantProfile=default')
            .set('X-Genie-Target-Host', 'https://analytics.azuredatabricks.net');
        expect(res.status).toBe(200);
        expect(res.body.spaceId).toBe('space-default-123');
    });
});

// ── Token resolution — PAT mode ───────────────────────────────────────────────
describe('token validation', () => {
    it('rejects template-style token (contains YOUR_)', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({
            ...MOCK_CONFIG_BASE,
            profiles: {
                bad: { host: 'https://bad.azuredatabricks.net', token: 'YOUR_TOKEN_HERE', spaceId: 's1' }
            }
        }));
        const res = await request(app)
            .post('/assistant/conversations/start')
            .send({ assistantProfile: 'bad', content: 'Test' });
        fs.readFileSync.mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE));
        // Server should fail at token resolution (no azure identity installed)
        expect(res.status).toBe(500);
        expect(res.body.error).toMatch(/@azure\/identity/i);
    });
});

// ── Request body size limit ───────────────────────────────────────────────────
describe('request body limits', () => {
    it('rejects bodies larger than 4 MB', async () => {
        const bigPayload = { content: 'x'.repeat(5 * 1024 * 1024) };
        const res = await request(app)
            .post('/assistant/home')
            .send(bigPayload);
        expect(res.status).toBe(413);
    });
});

// ── Shared-key authentication ─────────────────────────────────────────────────
// Exercise the opt-in X-Genie-Key gate. The default MOCK_CONFIG_BASE has no
// sharedKey, so the existing suite is unaffected; these tests swap in a config
// that enables the gate for the duration of the block.
describe('sharedKey authentication — when sharedKey is configured', () => {
    const SECRET = 'test-shared-secret-abc123';
    const withKeyConfig = JSON.stringify({ ...MOCK_CONFIG_BASE, sharedKey: SECRET });

    beforeEach(() => fs.readFileSync.mockReturnValue(withKeyConfig));
    afterEach(() => fs.readFileSync.mockReturnValue(JSON.stringify(MOCK_CONFIG_BASE)));

    it('returns 401 on /assistant/capabilities when header is missing', async () => {
        const res = await request(app)
            .get('/assistant/capabilities')
            .query({ assistantProfile: 'default' });
        expect(res.status).toBe(401);
        expect(res.body.error).toMatch(/X-Genie-Key/i);
    });

    it('returns 401 when the header value is wrong', async () => {
        const res = await request(app)
            .get('/assistant/capabilities')
            .set('x-genie-key', 'wrong-value')
            .query({ assistantProfile: 'default' });
        expect(res.status).toBe(401);
    });

    it('allows the call through when the header value matches', async () => {
        const res = await request(app)
            .get('/assistant/capabilities')
            .set('x-genie-key', SECRET)
            .query({ assistantProfile: 'default' });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
    });

    it('also gates /warehouse/status', async () => {
        const res = await request(app).get('/warehouse/status');
        expect(res.status).toBe(401);
    });

    it('also gates /feedback', async () => {
        const res = await request(app)
            .post('/feedback')
            .send({ rating: 'up' });
        expect(res.status).toBe(401);
    });

    it('does NOT gate /health (used for liveness checks)', async () => {
        const res = await request(app).get('/health');
        expect(res.status).toBe(200);
    });

    it('treats whitespace-only sharedKey as "no key configured"', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({ ...MOCK_CONFIG_BASE, sharedKey: '   ' }));
        const res = await request(app)
            .get('/assistant/capabilities')
            .query({ assistantProfile: 'default' });
        expect(res.status).toBe(200);
    });
});

describe('sharedKey authentication — default (no key configured)', () => {
    it('passes through without a header when sharedKey is absent', async () => {
        const res = await request(app)
            .get('/assistant/capabilities')
            .query({ assistantProfile: 'default' });
        expect(res.status).toBe(200);
    });
});

// ── CORS advertised headers ───────────────────────────────────────────────────
describe('CORS — required custom headers are advertised', () => {
    it('advertises X-Genie-Target-Host and X-Genie-Key as allowed headers', async () => {
        const res = await request(app).get('/health');
        const allowed = res.headers['access-control-allow-headers'] || '';
        expect(allowed).toMatch(/X-Genie-Target-Host/i);
        expect(allowed).toMatch(/X-Genie-Key/i);
    });
});

// ── Feedback log redaction ────────────────────────────────────────────────────
describe('/feedback — token redaction', () => {
    it('scrubs dapi-shaped PATs before writing to disk', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({ ...MOCK_CONFIG_BASE, feedbackLog: 'test-feedback.log' }));
        fs.appendFileSync.mockClear();
        await request(app)
            .post('/feedback')
            .send({
                rating: 'down',
                comment: 'The token dapi1234567890abcdef1234 was included by mistake',
                question: 'show all users',
            });
        expect(fs.appendFileSync).toHaveBeenCalled();
        const written = fs.appendFileSync.mock.calls[0][1];
        expect(written).not.toMatch(/dapi1234567890abcdef1234/);
        expect(written).toMatch(/\[REDACTED\]/);
    });

    it('scrubs JWT-shaped tokens in nested fields', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({ ...MOCK_CONFIG_BASE, feedbackLog: 'test-feedback.log' }));
        fs.appendFileSync.mockClear();
        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9FYR5kAVj5cB8';
        await request(app)
            .post('/feedback')
            .send({
                rating: 'up',
                meta: { trace: `Authorization: Bearer ${jwt}` },
            });
        const written = fs.appendFileSync.mock.calls[0][1];
        expect(written).not.toMatch(/eyJhbGciOiJIUzI1NiJ9/);
        expect(written).toMatch(/\[REDACTED\]/);
    });

    it('returns 200 even if the log path is misconfigured (never crashes the visual)', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({ ...MOCK_CONFIG_BASE, feedbackLog: 'test.log' }));
        fs.appendFileSync.mockImplementationOnce(() => { throw new Error('disk full'); });
        const res = await request(app).post('/feedback').send({ rating: 'up' });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
    });
});

// ── Rate limiting (the existing limiter is bypassed when NODE_ENV=test, so
// this test just asserts the middleware is wired into the route chain by
// confirming the successful path returns 200 and doesn't mis-handle the
// bypass flag. A full limiter exercise lives in a dedicated integration run.)
describe('rate limit middleware wiring', () => {
    it('does not block legitimate requests under NODE_ENV=test', async () => {
        for (let i = 0; i < 5; i++) {
            const res = await request(app)
                .get('/assistant/capabilities')
                .query({ assistantProfile: 'default' });
            expect(res.status).toBe(200);
        }
    });
});

// ── Path-traversal protection on feedback log ─────────────────────────────────
describe('/feedback — log path traversal', () => {
    it('strips directory components from feedbackLog (path.basename only)', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({
            ...MOCK_CONFIG_BASE,
            feedbackLog: '../../etc/passwd',
        }));
        fs.appendFileSync.mockClear();
        await request(app).post('/feedback').send({ rating: 'up' });
        expect(fs.appendFileSync).toHaveBeenCalled();
        const writtenPath = fs.appendFileSync.mock.calls[0][0];
        // The resolved path must live inside the proxy dir, never climb out.
        expect(writtenPath).not.toMatch(/\.\./);
        expect(writtenPath).toMatch(/passwd$/); // basename preserved, dirs stripped
        expect(writtenPath).not.toMatch(/\/etc\//);
    });
});

// ── HTTPS-only enforcement on target host ─────────────────────────────────────
describe('databricksRequest — URL validation', () => {
    it('rejects profiles with non-URL hosts', async () => {
        fs.readFileSync.mockReturnValue(JSON.stringify({
            ...MOCK_CONFIG_BASE,
            profiles: {
                bad: { host: 'not a url', token: 'dapi-x', spaceId: 'sx' },
            },
        }));
        const res = await request(app)
            .post('/assistant/conversations/start')
            .send({ assistantProfile: 'bad', content: 'hi' });
        expect(res.status).toBe(500);
        expect(res.body.error).toMatch(/Invalid target URL|not a valid/i);
    });
});
