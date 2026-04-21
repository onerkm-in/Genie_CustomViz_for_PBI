'use strict';

const express = require('express');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

let azureIdentity = null;
try {
    azureIdentity = require('@azure/identity');
} catch {
    // @azure/identity not installed — PAT-only mode
}

const CONFIG_PATH = path.join(__dirname, 'config.json');

// Re-read config on every request so profile changes take effect without restart.
// A short in-memory TTL avoids re-parsing the JSON file 50+ times per Genie
// exchange (middleware, profile resolution, warehouse probe, each poll).
// In tests we bypass the cache so mocked fs.readFileSync values still flow
// through on every call.
const CONFIG_CACHE_TTL_MS = 30000;
let _cfgCache = null;
let _cfgCacheAt = 0;
function cfg() {
    if (process.env.NODE_ENV !== 'test') {
        const now = Date.now();
        if (_cfgCache && (now - _cfgCacheAt) < CONFIG_CACHE_TTL_MS) {
            return _cfgCache;
        }
        _cfgCache = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        _cfgCacheAt = now;
        return _cfgCache;
    }
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

// ── In-memory conversation → context mapping ──────────────────────────────────
// Populated when a conversation starts so polling GETs can resolve the right
// space and profile even without a request body.
const conversationMap = new Map(); // conversationId → { spaceId, profileName }

function storeConversation(conversationId, spaceId, profileName) {
    if (conversationId) {
        conversationMap.set(String(conversationId), { spaceId, profileName });
    }
}

// ── Profile resolution ────────────────────────────────────────────────────────
function profileByName(name) {
    if (!name) return null;
    const c = cfg();
    const p = c.profiles?.[name] ?? null;
    return p ? { profile: p, name } : null;
}

function profileByHost(targetHost) {
    if (!targetHost) return null;
    const c = cfg();
    const needle = targetHost.replace(/\/$/, '').toLowerCase();
    const match = Object.values(c.profiles ?? {}).find(
        p => p.host.replace(/\/$/, '').toLowerCase() === needle
    );
    return match ? { profile: match, name: 'host-matched' } : null;
}

// Returns { profile, name } or null.
// Resolution order: explicit name → host-header match → default profile.
function resolveProfile(body, query, headers) {
    const name = body?.assistantProfile || query?.assistantProfile;
    if (name) {
        const byName = profileByName(name);
        if (byName) return byName;
        // Explicit name was given but not found — don't fall through
        return null;
    }

    const byHost = profileByHost(headers?.['x-genie-target-host']);
    if (byHost) return byHost;

    return profileByName('default');
}

// ── Token resolution ──────────────────────────────────────────────────────────
// Uses PAT if configured. Otherwise falls back to Azure Identity
// (Managed Identity / Service Principal / az login) to obtain an OAuth token.
const DATABRICKS_SCOPE = '2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default'; // Databricks resource ID
let azureCredential = null;
const tokenCache = new Map(); // host → { token, expiresAt }

async function resolveToken(profile) {
    // If a PAT is explicitly configured, use it
    if (profile.token && profile.token.trim() && !profile.token.includes('YOUR_')) {
        return profile.token.trim();
    }

    // Try Azure Identity
    if (!azureIdentity) {
        throw new Error(
            'No access token configured and @azure/identity is not installed. '
            + 'Either set a PAT in config.json or run: npm install @azure/identity'
        );
    }

    const host = profile.host.replace(/\/$/, '').toLowerCase();
    const cached = tokenCache.get(host);
    if (cached && cached.expiresAt > Date.now() + 60000) {
        return cached.token;
    }

    if (!azureCredential) {
        azureCredential = new azureIdentity.DefaultAzureCredential();
        console.log('[auth] Using Azure Identity (DefaultAzureCredential) for token acquisition');
    }

    const accessToken = await azureCredential.getToken(DATABRICKS_SCOPE);
    tokenCache.set(host, {
        token: accessToken.token,
        expiresAt: accessToken.expiresOnTimestamp
    });
    console.log(`[auth] Acquired Azure token for ${host} (expires ${new Date(accessToken.expiresOnTimestamp).toISOString()})`);
    return accessToken.token;
}

// ── Databricks HTTP ───────────────────────────────────────────────────────────
// Persistent keep-alive agent: reuses TCP+TLS connections across requests,
// saving ~200-400ms per call vs creating a fresh handshake every time.
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 4 });

function databricksRequest(profile, method, urlPath, body) {
    return new Promise(async (resolve, reject) => {
        let token;
        try {
            token = await resolveToken(profile);
        } catch (err) {
            return reject(err);
        }

        const base = profile.host.replace(/\/$/, '');
        let fullUrl;
        try {
            fullUrl = new URL(base + urlPath);
        } catch {
            return reject(new Error(`Invalid target URL: ${base + urlPath}`));
        }

        const isHttps = fullUrl.protocol === 'https:';
        const lib = isHttps ? https : http;
        const bodyStr = body ? JSON.stringify(body) : null;

        const options = {
            hostname: fullUrl.hostname,
            port: fullUrl.port || (isHttps ? 443 : 80),
            path: fullUrl.pathname + fullUrl.search,
            method,
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json',
                ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {})
            },
            timeout: 35000,
            agent: isHttps ? keepAliveAgent : undefined
        };

        const req = lib.request(options, resp => {
            const chunks = [];
            resp.on('data', c => chunks.push(c));
            resp.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                try {
                    const json = JSON.parse(raw);
                    if (resp.statusCode >= 200 && resp.statusCode < 300) {
                        resolve(json);
                    } else {
                        reject(new Error(`Databricks ${resp.statusCode}: ${raw.slice(0, 400)}`));
                    }
                } catch {
                    reject(new Error(`Non-JSON from Databricks (${resp.statusCode}): ${raw.slice(0, 200)}`));
                }
            });
        });

        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Databricks request timed out after 35s')));
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

// ── Warehouse auto-start ──────────────────────────────────────────────────────
// If the profile has a warehouseId, check its state and start it if stopped.
// Returns immediately if already running. Polls until RUNNING or timeout.
//
// Cost guardrail: we memoise recent "started" events per warehouseId and
// refuse to re-issue a /start if the last attempt was within the cooldown
// window. Prevents a misbehaving visual (or a tight retry loop) from racking
// up DBU charges by repeatedly starting/stopping the same warehouse.
const WAREHOUSE_START_COOLDOWN_MS = 60 * 1000;
const warehouseStartLog = new Map(); // warehouseId → last-start timestamp (ms)

// Cache "we saw this warehouse RUNNING at time X" so we can skip the
// probe-before-every-Genie-call round trip. TTL is short (60s) because a
// warehouse auto-stops on idle — once it does, Databricks will surface the
// STOPPED state on the next request and we simply refill the cache.
const WAREHOUSE_RUNNING_TTL_MS = 5 * 60 * 1000;
const warehouseRunningLog = new Map(); // warehouseId → lastSeenRunning timestamp

async function ensureWarehouseRunning(profile) {
    const warehouseId = profile.warehouseId;
    if (!warehouseId) return; // No warehouse ID configured — skip

    // Fast path: we saw it RUNNING recently, skip the probe entirely.
    const lastRunning = warehouseRunningLog.get(warehouseId) || 0;
    if ((Date.now() - lastRunning) < WAREHOUSE_RUNNING_TTL_MS) {
        return;
    }

    try {
        const info = await databricksRequest(profile, 'GET', `/api/2.0/sql/warehouses/${warehouseId}`);
        const state = (info.state || '').toUpperCase();
        console.log(`[warehouse] ${warehouseId} state=${state}`);

        if (state === 'RUNNING') {
            warehouseRunningLog.set(warehouseId, Date.now());
            return;
        }

        if (state === 'STOPPED' || state === 'TERMINATED') {
            const lastStart = warehouseStartLog.get(warehouseId) || 0;
            const elapsed = Date.now() - lastStart;
            if (elapsed < WAREHOUSE_START_COOLDOWN_MS) {
                const waitSec = Math.ceil((WAREHOUSE_START_COOLDOWN_MS - elapsed) / 1000);
                console.log(`[warehouse] ${warehouseId} start skipped (cooldown, ${waitSec}s remaining)`);
            } else {
                console.log(`[warehouse] Starting ${warehouseId}...`);
                warehouseStartLog.set(warehouseId, Date.now());
                await databricksRequest(profile, 'POST', `/api/2.0/sql/warehouses/${warehouseId}/start`, {});
            }
        }

        // Poll until RUNNING (up to 5 minutes)
        const maxAttempts = 60;
        const interval = 5000;
        for (let i = 0; i < maxAttempts; i++) {
            await new Promise(r => setTimeout(r, interval));
            const poll = await databricksRequest(profile, 'GET', `/api/2.0/sql/warehouses/${warehouseId}`);
            const currentState = (poll.state || '').toUpperCase();
            console.log(`[warehouse] Poll ${i + 1}/${maxAttempts}: ${currentState}`);
            if (currentState === 'RUNNING') {
                console.log(`[warehouse] ${warehouseId} is now RUNNING`);
                warehouseRunningLog.set(warehouseId, Date.now());
                return;
            }
            if (currentState === 'DELETED' || currentState === 'FAILED') {
                throw new Error(`Warehouse ${warehouseId} is in ${currentState} state`);
            }
        }
        throw new Error(`Warehouse ${warehouseId} did not start within 5 minutes`);
    } catch (err) {
        console.warn(`[warehouse] Auto-start issue: ${err.message}`);
        throw err;
    }
}

// ── App ───────────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '4mb' }));

// CORS — Power BI Desktop WebView requires permissive headers.
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Genie-Target-Host, X-Genie-Key');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// ── Shared-key auth ──────────────────────────────────────────────────────────
// Opt-in protection: when config.json sets `sharedKey`, every /assistant/*,
// /warehouse/*, and /feedback call must send the matching X-Genie-Key header.
// Leaving `sharedKey` unset (the default for local dev) preserves existing
// behaviour — localhost-only binding is still the primary defence.
function sharedKeyMiddleware(req, res, next) {
    const required = cfg().sharedKey;
    if (!required || !String(required).trim()) return next();
    const provided = req.headers['x-genie-key'];
    if (provided && String(provided) === String(required)) return next();
    return res.status(401).json({
        error: 'Missing or invalid X-Genie-Key header. Set the Proxy Shared Key in the visual format pane.'
    });
}

// ── Rate limiting ─────────────────────────────────────────────────────────────
// Localhost-only binding already prevents external abuse, but a runaway
// visual (bug loop / double-click) could still burn DBUs. Apply a per-IP
// sliding window limit on all /assistant/* routes.
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 120; // requests per IP per window
const rateLimitBuckets = new Map(); // ip → number[] (timestamps)

function rateLimitMiddleware(req, res, next) {
    // Tests bypass: unit tests fire many sequential requests through the
    // same loopback IP and would otherwise trip the limit and poison other
    // tests' assertions.
    if (process.env.NODE_ENV === 'test') return next();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const bucket = (rateLimitBuckets.get(ip) || []).filter(ts => ts > cutoff);
    if (bucket.length >= RATE_LIMIT_MAX) {
        res.setHeader('Retry-After', String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)));
        return res.status(429).json({
            error: `Too many requests (limit ${RATE_LIMIT_MAX} per ${RATE_LIMIT_WINDOW_MS / 1000}s). Slow down.`
        });
    }
    bucket.push(now);
    rateLimitBuckets.set(ip, bucket);
    next();
}

app.use('/assistant', rateLimitMiddleware);
app.use('/warehouse', rateLimitMiddleware);
app.use('/assistant', sharedKeyMiddleware);
app.use('/warehouse', sharedKeyMiddleware);
app.use('/feedback', sharedKeyMiddleware);

// ── Audit logging ─────────────────────────────────────────────────────────────
// Lightweight structured log: who (ip), what (route), which profile, and result.
// NOT a replacement for Databricks unified audit logs, but helps trace local
// development and misbehaving clients.
function auditLog(req, { profileName, spaceId, action, status, detail }) {
    const ts = new Date().toISOString();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const ua = (req.headers['user-agent'] || '').slice(0, 80);
    const line = JSON.stringify({
        ts, ip, ua, action, route: `${req.method} ${req.originalUrl}`,
        profile: profileName || null, spaceId: spaceId || null,
        status: status ?? null, detail: detail ?? null
    });
    console.log('[audit]', line);
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
    const c = cfg();
    res.json({ ok: true, profiles: Object.keys(c.profiles ?? {}), port: c.port });
});

// ── Capabilities (visual connection test) ─────────────────────────────────────
app.get('/assistant/capabilities', (req, res) => {
    const resolved = resolveProfile({}, req.query, req.headers);
    if (!resolved) return res.status(404).json({ error: 'No matching profile configured. Check config.json.' });
    res.json({ assistantProfile: req.query.assistantProfile || 'default', spaceId: resolved.profile.spaceId, ok: true });
});

// ── Home (welcome screen snapshot) ───────────────────────────────────────────
// Returns an empty payload so the visual falls back to its local home model.
// Extend this route to call an LLM or Genie to generate richer home content.
app.post('/assistant/home', (req, res) => {
    const resolved = resolveProfile(req.body, {}, req.headers);
    res.json({
        snapshot: [],
        risks: [],
        opportunities: [],
        changes: [],
        suggestedActions: [],
        generatedBy: 'proxy',
        assistantProfile: resolved?.name || 'default'
    });
});

// ── Warehouse status ──────────────────────────────────────────────────────────
app.get('/warehouse/status', async (req, res) => {
    const resolved = resolveProfile({}, req.query, req.headers);
    if (!resolved) return res.status(400).json({ error: 'No matching profile configured' });
    const warehouseId = resolved.profile.warehouseId;
    if (!warehouseId) return res.json({ configured: false, state: 'unknown' });

    try {
        const info = await databricksRequest(resolved.profile, 'GET', `/api/2.0/sql/warehouses/${warehouseId}`);
        res.json({ configured: true, state: info.state, name: info.name, warehouseId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Warehouse start (manual trigger) ─────────────────────────────────────────
app.post('/warehouse/start', async (req, res) => {
    const resolved = resolveProfile(req.body, {}, req.headers);
    if (!resolved) return res.status(400).json({ error: 'No matching profile configured' });
    const warehouseId = resolved.profile.warehouseId;
    if (!warehouseId) return res.status(400).json({ error: 'No warehouseId configured in profile' });

    try {
        await ensureWarehouseRunning(resolved.profile);
        res.json({ ok: true, state: 'RUNNING' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Start conversation ────────────────────────────────────────────────────────
app.post('/assistant/conversations/start', async (req, res) => {
    const resolved = resolveProfile(req.body, {}, req.headers);
    if (!resolved) return res.status(400).json({ error: 'No matching profile configured' });

    const { spaceId, content, contextText } = req.body;
    const targetSpaceId = spaceId || resolved.profile.spaceId;
    const fullContent = [contextText, content].filter(Boolean).join('\n\n');

    try {
        await ensureWarehouseRunning(resolved.profile);
        const data = await databricksRequest(
            resolved.profile, 'POST',
            `/api/2.0/genie/spaces/${targetSpaceId}/start-conversation`,
            { content: fullContent }
        );
        const convId = data.conversation_id ?? data.conversation?.id;
        storeConversation(convId, targetSpaceId, resolved.name);
        console.log(`[start] profile=${resolved.name} space=${targetSpaceId} conv=${convId}`);
        res.json(data);
    } catch (err) {
        console.error('[start-conversation]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Send message ──────────────────────────────────────────────────────────────
app.post('/assistant/conversations/:conversationId/messages', async (req, res) => {
    const { conversationId } = req.params;
    const resolved = resolveProfile(req.body, {}, req.headers);
    if (!resolved) return res.status(400).json({ error: 'No matching profile configured' });

    const stored = conversationMap.get(conversationId);
    const targetSpaceId = stored?.spaceId || req.body.spaceId || resolved.profile.spaceId;
    const { content, contextText } = req.body;
    const fullContent = [contextText, content].filter(Boolean).join('\n\n');

    try {
        await ensureWarehouseRunning(resolved.profile);
        const data = await databricksRequest(
            resolved.profile, 'POST',
            `/api/2.0/genie/spaces/${targetSpaceId}/conversations/${conversationId}/messages`,
            { content: fullContent }
        );
        storeConversation(conversationId, targetSpaceId, resolved.name);
        console.log(`[send] profile=${resolved.name} space=${targetSpaceId} conv=${conversationId}`);
        res.json(data);
    } catch (err) {
        console.error('[send-message]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Query result enrichment ───────────────────────────────────────────────────
// The Genie message poll returns text + SQL in attachments, but the actual
// query result data lives behind a separate endpoint.  This function detects
// completed messages with query attachments, fetches the result, and injects
// it inline so the visual doesn't need a second round-trip.
async function enrichQueryResults(profile, spaceId, conversationId, messageId, data) {
    const status = (data.status || '').toUpperCase();
    if (status !== 'COMPLETED' || !data.attachments) return data;

    for (let i = 0; i < data.attachments.length; i++) {
        const att = data.attachments[i];
        if (!att.query || att.query.result?.data_table) continue;

        try {
            const result = await databricksRequest(
                profile, 'GET',
                `/api/2.0/genie/spaces/${spaceId}/conversations/${conversationId}/messages/${messageId}/query-result`
            );

            const stmt = result.statement_response || result;
            const columns = stmt.manifest?.schema?.columns || [];
            const typedRows = stmt.result?.data_typed_array || stmt.result?.data_array || [];

            if (columns.length > 0) {
                const rows = typedRows.map(row =>
                    Array.isArray(row)
                        ? row
                        : (row.values || []).map(v => v.str ?? v.value ?? null)
                );

                att.query.result = {
                    columns: columns.map(c => ({ name: c.name, type: c.type_name })),
                    data_table: rows
                };

                console.log(`[poll] msg=${messageId} att#${i} enriched: ${columns.length} cols, ${rows.length} rows`);
            } else {
                // Surface the shape so the visual can show a useful error rather
                // than silently displaying "no data".
                att.query.result = att.query.result || {};
                att.query.result.enrichmentWarning =
                    'Genie returned a COMPLETED status but the query-result payload had no columns.';
                console.warn(`[poll] msg=${messageId} att#${i} enrichment produced no columns`);
            }
        } catch (err) {
            // Attach the failure to the attachment so the visual can distinguish
            // "query still running" from "fetch of ready data failed".
            att.query.result = att.query.result || {};
            att.query.result.enrichmentError = err.message;
            console.warn(`[poll] msg=${messageId} att#${i} enrichment failed: ${err.message}`);
        }
    }

    return data;
}

// ── Poll message status ───────────────────────────────────────────────────────
// The visual sends ?assistantProfile and ?spaceId as query params (see genie.ts)
// so this works even after a proxy restart clears the in-memory map.
app.get('/assistant/conversations/:conversationId/messages/:messageId', async (req, res) => {
    const { conversationId, messageId } = req.params;

    const stored = conversationMap.get(conversationId);
    const profileName = stored?.profileName || req.query.assistantProfile;
    const resolved = profileByName(profileName)
        || profileByHost(req.headers['x-genie-target-host'])
        || profileByName('default');

    if (!resolved) return res.status(400).json({ error: 'Cannot resolve profile for this conversation' });
    const actualProfile = resolved.profile;

    const targetSpaceId = stored?.spaceId || req.query.spaceId || actualProfile.spaceId;

    try {
        const data = await databricksRequest(
            actualProfile, 'GET',
            `/api/2.0/genie/spaces/${targetSpaceId}/conversations/${conversationId}/messages/${messageId}`
        );
        await enrichQueryResults(actualProfile, targetSpaceId, conversationId, messageId, data);
        auditLog(req, { profileName: resolved.name, spaceId: targetSpaceId, action: 'poll', status: (data.status || '').toUpperCase() });
        res.json(data);
    } catch (err) {
        console.error('[poll]', err.message);
        auditLog(req, { profileName: resolved.name, spaceId: targetSpaceId, action: 'poll', status: 'ERROR', detail: err.message });
        res.status(500).json({ error: err.message });
    }
});

// ── Feedback log ──────────────────────────────────────────────────────────────
// Writes redacted feedback events to a rotating log. Caps total size so a
// noisy visual (or a disk-full attacker) can't fill the host filesystem.
const FEEDBACK_LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MB per file
const FEEDBACK_LOG_KEEP = 3;                    // feedback.log + .1 + .2
const TOKEN_REDACT_RE = /\b(dapi[a-f0-9]{16,}|eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+)\b/g;

function redactFeedbackPayload(body) {
    // Stringify → redact tokens → parse back. Covers nested fields without
    // a recursive walker. Falls back to the raw body if parsing fails.
    try {
        const json = JSON.stringify(body);
        const safe = json.replace(TOKEN_REDACT_RE, '[REDACTED]');
        return JSON.parse(safe);
    } catch {
        return body;
    }
}

function rotateFeedbackLog(logPath) {
    try {
        if (!fs.existsSync(logPath)) return;
        const stat = fs.statSync(logPath);
        if (stat.size < FEEDBACK_LOG_MAX_BYTES) return;
        for (let i = FEEDBACK_LOG_KEEP - 1; i >= 1; i--) {
            const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
            const dst = `${logPath}.${i}`;
            if (fs.existsSync(src)) {
                try { fs.renameSync(src, dst); } catch { /* best effort */ }
            }
        }
    } catch (err) {
        console.warn('[feedback] log rotation failed:', err.message);
    }
}

app.post('/feedback', (req, res) => {
    try {
        const c = cfg();
        if (c.feedbackLog) {
            const safeName = path.basename(c.feedbackLog);
            const logPath = path.resolve(__dirname, safeName);
            rotateFeedbackLog(logPath);
            const safeBody = redactFeedbackPayload(req.body);
            fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...safeBody }) + '\n', 'utf8');
        }
    } catch (err) {
        console.warn('[feedback] log write failed:', err.message);
    }
    res.json({ ok: true });
});

// ── Start ─────────────────────────────────────────────────────────────────────
if (require.main === module) {
    const config = cfg();
    const port = config.port || 8787;

    // Bind IPv4 loopback — primary address; use http://127.0.0.1:<port> in clients.
    // Using 127.0.0.1 explicitly avoids the ~2s Windows localhost/IPv6 fallback
    // penalty that occurs when clients use the "localhost" hostname.
    http.createServer(app).listen(port, '127.0.0.1', () => {
        console.log(`\nGenie for Power BI proxy  →  http://127.0.0.1:${port}`);
        console.log(`Profiles     →  ${Object.keys(config.profiles ?? {}).join(', ')}`);
        console.log(`Auth         →  ${azureIdentity ? 'PAT + Azure Identity fallback' : 'PAT only (install @azure/identity for managed identity)'}`);
        console.log(`Health check →  http://127.0.0.1:${port}/health`);
        console.log(`Visual URL   →  set apiBaseUrl = http://127.0.0.1:${port} (NOT localhost)\n`);
    });

    // Also bind IPv6 loopback so clients using "localhost" (which resolves to ::1
    // first on Windows) connect immediately instead of timing out and retrying.
    const server6 = http.createServer(app);
    server6.on('error', () => {}); // IPv6 loopback may be disabled; silently skip
    server6.listen(port, '::1');
}

module.exports = { app, conversationMap };
