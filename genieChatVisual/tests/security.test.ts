/**
 * security.test.ts
 *
 * Visual-side security, authentication, and platform-hardening checks.
 * These tests pin down behaviours that protect the token, filter bad URLs,
 * surface configuration risks, and keep the pbiviz well-behaved inside the
 * Power BI Desktop sandbox.
 *
 * Anything that crosses the network lives in genie.test.ts (XHR-level) or
 * proxy/tests/server.test.js (HTTP-level); this file keeps the focus on
 * browser-side checks that travel with the .pbix file.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
    validateUrl,
    getConfigIssues,
    getConfigWarnings,
    computeConnectionStatus,
} from '../src/visualHelpers';
import { GenieClient } from '../src/genie';

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeSettings(overrides: Partial<Record<string, any>> = {}): any {
    return {
        connectionMode: overrides.connectionMode ?? 'auto',
        host: overrides.host ?? '',
        apiBaseUrl: overrides.apiBaseUrl ?? '',
        assistantProfile: overrides.assistantProfile ?? '',
        token: overrides.token ?? '',
        spaceId: overrides.spaceId ?? '',
        warehouseId: overrides.warehouseId ?? '',
        proxyKey: overrides.proxyKey ?? '',
        genieFields: overrides.genieFields ?? '',
        domainGuidance: overrides.domainGuidance ?? '',
        sendContextToGenie: overrides.sendContextToGenie ?? true,
        darkMode: overrides.darkMode ?? true,
        showSql: false,
        showTrace: false,
        showGuidedFilters: false,
        allowReportActions: true,
        devMode: false,
        insightsPrompt: '',
        refreshInsights: false,
    };
}

/* ── URL scheme hardening ─────────────────────────────────────────────────── */

describe('validateUrl — rejects hostile and non-standard schemes', () => {
    const bad = [
        'javascript:alert(1)',
        'JavaScript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///C:/Windows/System32/drivers/etc/hosts',
        'vbscript:msgbox(1)',
        'chrome://settings',
        'about:blank',
        'ftp://legacy.example.com',
        '//no-scheme-relative.example.com',
    ];
    for (const url of bad) {
        it(`rejects ${url}`, () => {
            const reason = validateUrl(url, 'Workspace URL');
            expect(reason).not.toBeNull();
            expect(reason).toMatch(/must use http or https|not a valid URL/);
        });
    }

    it('accepts https urls', () => {
        expect(validateUrl('https://adb-123.azuredatabricks.net', 'Workspace URL')).toBeNull();
    });

    it('accepts http urls (local dev proxy)', () => {
        expect(validateUrl('http://localhost:8787', 'API Base URL')).toBeNull();
    });

    it('treats empty string as valid (caller handles requiredness separately)', () => {
        expect(validateUrl('', 'x')).toBeNull();
        expect(validateUrl('   ', 'x')).toBeNull();
    });

    it('rejects URLs with spaces / garbage', () => {
        expect(validateUrl('not a url', 'x')).not.toBeNull();
        expect(validateUrl('https://', 'x')).not.toBeNull();
    });
});

/* ── Config warnings: privacy and token-custody ───────────────────────────── */

describe('getConfigWarnings — token custody', () => {
    it('red-flags PAT stored in .pbix in explicit direct mode', () => {
        const warnings = getConfigWarnings(makeSettings({
            connectionMode: 'direct',
            host: 'https://adb.azure.com',
            token: 'dapi1234567890abcdef',
            spaceId: 's',
        }));
        expect(warnings.some(w => /access token/i.test(w))).toBe(true);
    });

    it('red-flags PAT stored in .pbix in auto mode without proxy URL', () => {
        const warnings = getConfigWarnings(makeSettings({
            connectionMode: 'auto',
            host: 'https://adb.azure.com',
            token: 'dapi1234',
        }));
        expect(warnings.some(w => /access token/i.test(w))).toBe(true);
    });

    it('does NOT flag PAT when proxy mode is active (proxy owns the token)', () => {
        const warnings = getConfigWarnings(makeSettings({
            connectionMode: 'proxy',
            host: 'https://adb.azure.com',
            apiBaseUrl: 'http://localhost:8787',
            token: 'dapi1234',
        }));
        expect(warnings.some(w => /access token/i.test(w))).toBe(false);
    });

    it('flags a proxyKey configured in direct mode (will never be sent)', () => {
        const warnings = getConfigWarnings(makeSettings({
            connectionMode: 'direct',
            host: 'https://adb.azure.com',
            token: 't',
            spaceId: 's',
            proxyKey: 'abc',
        }));
        expect(warnings.some(w => /Proxy Shared Key is ignored/i.test(w))).toBe(true);
    });

    it('flags a warehouseId configured in proxy mode (only proxy/config.json controls it)', () => {
        const warnings = getConfigWarnings(makeSettings({
            connectionMode: 'proxy',
            host: 'https://adb.azure.com',
            apiBaseUrl: 'http://localhost:8787',
            warehouseId: 'wh-123',
        }));
        expect(warnings.some(w => /SQL Warehouse ID is ignored/i.test(w))).toBe(true);
    });
});

/* ── Connection status indicator ──────────────────────────────────────────── */

describe('computeConnectionStatus — traffic light', () => {
    it('returns error (red) when config has blocking issues', () => {
        const settings = makeSettings({}); // empty
        const issues = getConfigIssues(settings);
        const warnings = getConfigWarnings(settings);
        const status = computeConnectionStatus(settings, issues, warnings);
        expect(status.level).toBe('error');
        expect(status.label).toMatch(/Not connected/i);
        expect(status.details.length).toBeGreaterThan(0);
    });

    it('returns warn (amber) when direct mode stores a PAT', () => {
        const settings = makeSettings({
            connectionMode: 'direct',
            host: 'https://adb.azure.com',
            token: 'dapi-XXXXXXXXXXXXXXXX',
            spaceId: 's1',
        });
        const status = computeConnectionStatus(settings, [], getConfigWarnings(settings));
        expect(status.level).toBe('warn');
        expect(status.tooltip).toMatch(/report author|configuration/i);
    });

    it('returns caution (blue) for direct mode with no token (degenerate but valid input)', () => {
        // getConfigIssues would flag this; but if caller already suppressed issues,
        // the status should still surface the direct-mode caveat.
        const settings = makeSettings({
            connectionMode: 'direct',
            host: 'https://adb.azure.com',
            token: '', // no token → no PAT-in-pbix warning
            spaceId: '',
        });
        const status = computeConnectionStatus(settings, [], []);
        expect(status.level).toBe('caution');
        expect(status.modeLabel).toBe('Direct');
    });

    it('returns ok (green) for a clean proxy setup', () => {
        const settings = makeSettings({
            connectionMode: 'proxy',
            host: 'https://adb.azure.com',
            apiBaseUrl: 'http://localhost:8787',
            assistantProfile: 'default',
        });
        const status = computeConnectionStatus(settings, [], []);
        expect(status.level).toBe('ok');
        expect(status.modeLabel).toBe('Managed');
    });

    it('error state outranks warnings (blocker wins the pill)', () => {
        const settings = makeSettings({
            connectionMode: 'direct',
            host: 'https://adb.azure.com',
            token: 'dapi-xxxx',
            // spaceId missing → configIssues non-empty
        });
        const issues = getConfigIssues(settings);
        const warnings = getConfigWarnings(settings);
        expect(issues.length).toBeGreaterThan(0);
        expect(warnings.length).toBeGreaterThan(0);
        const status = computeConnectionStatus(settings, issues, warnings);
        expect(status.level).toBe('error');
    });

    it('tooltip text is informative and non-empty for every level', () => {
        const cases: any[] = [
            { settings: makeSettings({}), expectLevel: 'error' },
            {
                settings: makeSettings({
                    connectionMode: 'direct', host: 'https://adb', token: 't', spaceId: 's'
                }),
                expectLevel: 'warn',
            },
            {
                settings: makeSettings({
                    connectionMode: 'direct', host: 'https://adb', spaceId: '' // will issue
                }),
                expectLevel: 'error',
            },
            {
                settings: makeSettings({
                    connectionMode: 'proxy', host: 'https://adb',
                    apiBaseUrl: 'http://localhost:8787', assistantProfile: 'd',
                }),
                expectLevel: 'ok',
            },
        ];
        for (const c of cases) {
            const issues = getConfigIssues(c.settings);
            const warnings = getConfigWarnings(c.settings);
            const status = computeConnectionStatus(c.settings, issues, warnings);
            expect(status.level).toBe(c.expectLevel);
            expect(status.tooltip.length).toBeGreaterThan(20);
            expect(status.label).toBeTruthy();
            expect(status.modeLabel).toBeTruthy();
        }
    });
});

/* ── GenieClient header hygiene ───────────────────────────────────────────── */

function makeMockXHR() {
    let last: any = null;
    class MockXHR {
        method = '';
        url = '';
        headers: Record<string, string> = {};
        body: string | null = null;
        status = 200;
        responseText = '';
        timeout = 0;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        ontimeout: (() => void) | null = null;
        open(method: string, url: string) { this.method = method; this.url = url; last = this; }
        setRequestHeader(name: string, value: string) { this.headers[name] = value; }
        send(body: string | null) { this.body = body; last = this; }
    }
    return {
        MockXHR,
        getInstance: () => last,
    };
}

describe('GenieClient — proxy mode does NOT leak the PAT', () => {
    let mock: ReturnType<typeof makeMockXHR>;
    beforeEach(() => { mock = makeMockXHR(); vi.stubGlobal('XMLHttpRequest', mock.MockXHR); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('omits Authorization header when routed through a proxy, even if a token is set', () => {
        const client = new GenieClient({
            host: 'https://adb.azure.com',
            apiBaseUrl: 'http://localhost:8787',
            assistantProfile: 'default',
            token: 'dapi-SHOULD-NEVER-BE-SENT',
            spaceId: '',
            connectionMode: 'proxy',
        });
        void client.testConnection();
        const inst = mock.getInstance();
        expect(inst).not.toBeNull();
        expect(inst.headers['Authorization']).toBeUndefined();
        // But the routing header is still set so the proxy can dispatch.
        expect(inst.headers['X-Genie-Target-Host']).toBe('https://adb.azure.com');
    });

    it('sends X-Genie-Key header when proxyKey is set (proxy mode only)', () => {
        const client = new GenieClient({
            host: 'https://adb.azure.com',
            apiBaseUrl: 'http://localhost:8787',
            assistantProfile: 'default',
            token: '',
            spaceId: '',
            connectionMode: 'proxy',
            proxyKey: 'shared-secret-123',
        });
        void client.testConnection();
        const inst = mock.getInstance();
        expect(inst.headers['X-Genie-Key']).toBe('shared-secret-123');
    });

    it('does NOT send X-Genie-Key header in direct mode even if configured', () => {
        const client = new GenieClient({
            host: 'https://adb.azure.com',
            apiBaseUrl: '',
            token: 'dapi-t',
            spaceId: 'sp',
            connectionMode: 'direct',
            proxyKey: 'shared-secret-123', // author mis-set, should be ignored
        });
        void client.testConnection();
        const inst = mock.getInstance();
        expect(inst.headers['X-Genie-Key']).toBeUndefined();
    });

    it('sends Authorization header in direct mode (browser → Databricks)', () => {
        const client = new GenieClient({
            host: 'https://adb.azure.com',
            token: 'dapi-direct-token',
            spaceId: 'sp',
            connectionMode: 'direct',
        });
        void client.testConnection();
        const inst = mock.getInstance();
        expect(inst.headers['Authorization']).toBe('Bearer dapi-direct-token');
    });

    it('Content-Type is always JSON (no multipart/arbitrary types)', () => {
        const client = new GenieClient({
            host: 'https://adb.azure.com',
            token: 't',
            spaceId: 's',
            connectionMode: 'direct',
        });
        void client.testConnection();
        const inst = mock.getInstance();
        expect(inst.headers['Content-Type']).toBe('application/json');
    });
});

/* ── Platform hygiene ─────────────────────────────────────────────────────── */

describe('pbiviz manifest — declared WebAccess allow-list', () => {
    const capsPath = path.resolve(__dirname, '..', 'capabilities.json');
    const caps = JSON.parse(fs.readFileSync(capsPath, 'utf8'));
    const params = caps.privileges?.find((p: any) => p.name === 'WebAccess')?.parameters ?? [];

    it('includes a Databricks-shaped host pattern', () => {
        expect(params.some((p: string) => /databricks/i.test(p) || /azuredatabricks/i.test(p))).toBe(true);
    });

    it('permits loopback on the proxy port (dev path)', () => {
        const combined = params.join(' ');
        expect(/localhost/i.test(combined) || /127\.0\.0\.1/.test(combined)).toBe(true);
    });

    it('does NOT grant wildcard-everything (*) WebAccess', () => {
        expect(params).not.toContain('*');
        expect(params.some((p: string) => p === '*' || p === 'https://*')).toBe(false);
    });
});

describe('pbiviz manifest — object properties match settings', () => {
    const capsPath = path.resolve(__dirname, '..', 'capabilities.json');
    const caps = JSON.parse(fs.readFileSync(capsPath, 'utf8'));
    const props = caps.objects?.genieSettings?.properties ?? {};

    it('declares the new warehouseId and proxyKey properties', () => {
        expect(props.warehouseId).toBeDefined();
        expect(props.proxyKey).toBeDefined();
    });

    it('marks token, warehouseId, and proxyKey as text (not bool)', () => {
        for (const name of ['token', 'warehouseId', 'proxyKey']) {
            expect(props[name]?.type?.text).toBe(true);
        }
    });
});

describe('proxy config.example.json — no real credentials leaked', () => {
    const examplePath = path.resolve(__dirname, '..', '..', 'proxy', 'config.example.json');
    const raw = fs.readFileSync(examplePath, 'utf8');

    it('contains only placeholder values, never a real PAT', () => {
        // Real Databricks PATs are ~32+ chars after the dapi prefix.
        // Placeholders use YOUR_, uppercase, or obvious markers.
        const realLookingPat = /"dapi[a-f0-9]{16,}"/i;
        expect(realLookingPat.test(raw)).toBe(false);
    });

    it('references placeholder markers so humans notice they must edit', () => {
        expect(/YOUR_|placeholder|EXAMPLE|OPTIONAL_|WORKSPACE_ID/i.test(raw)).toBe(true);
    });
});
