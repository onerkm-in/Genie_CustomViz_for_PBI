/**
 * contextBuilder.test.ts
 *
 * Unit tests for genieChatVisual/src/contextBuilder.ts.
 * All functions under test are pure: no network, no DOM, no Power BI SDK at runtime.
 */

import { describe, it, expect } from 'vitest';
import { buildContext, buildGovernancePosture, buildMandatoryScope, redactPII, safeContextText, type FilterDimension } from '../src/contextBuilder';

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeDataView(categories: any[], values: any[] = []): any {
    return {
        categorical: {
            categories,
            values,
        }
    };
}

function makeCategory(displayName: string, queryName: string, vals: any[], roles: Record<string, boolean> = {}): any {
    return {
        source: { displayName, queryName, roles },
        values: vals,
    };
}

function makeValueSeries(displayName: string, vals: any[], roles: Record<string, boolean> = {}): any {
    return {
        source: { displayName, roles },
        values: vals,
    };
}

// ── redactPII ─────────────────────────────────────────────────────────────────
describe('redactPII', () => {
    it('redacts a plain email address', () => {
        expect(redactPII('Contact john.doe@example.com for info'))
            .toBe('Contact [redacted-email] for info');
    });

    it('redacts multiple email addresses in one string', () => {
        const result = redactPII('From: a@b.com To: c@d.org');
        expect(result).toBe('From: [redacted-email] To: [redacted-email]');
    });

    it('redacts a US phone number with dashes', () => {
        const result = redactPII('Call 555-123-4567 now');
        expect(result).toContain('[redacted-phone]');
        expect(result).not.toContain('555-123-4567');
    });

    it('redacts an international phone with country code', () => {
        const result = redactPII('Dial +1 (555) 987-6543');
        expect(result).toContain('[redacted-phone]');
    });

    it('does not modify strings with no PII', () => {
        expect(redactPII('Hello World')).toBe('Hello World');
        expect(redactPII('')).toBe('');
    });

    it('redacts both email and phone in the same string', () => {
        const result = redactPII('Email user@test.com or call 555-000-1111');
        expect(result).toContain('[redacted-email]');
        expect(result).toContain('[redacted-phone]');
        expect(result).not.toContain('user@test.com');
    });

    it('does not redact short numeric sequences that are not phones', () => {
        // 3 digits is not a phone
        expect(redactPII('ID 123')).toBe('ID 123');
    });

    it('handles email with subdomain', () => {
        const result = redactPII('Contact admin@mail.corp.example.org');
        expect(result).toContain('[redacted-email]');
    });
});

// ── safeContextText ───────────────────────────────────────────────────────────
describe('safeContextText', () => {
    it('is identical to redactPII behaviour', () => {
        const input = 'Region: East, Owner: bob@company.com';
        expect(safeContextText(input)).toBe(redactPII(input));
    });

    it('passes through clean text unchanged', () => {
        const input = '[Power BI Context]\n- Region: West\n- Sales: 1.20M';
        expect(safeContextText(input)).toBe(input);
    });
});

// ── buildContext — undefined / empty DataView ─────────────────────────────────
describe('buildContext — empty / missing data', () => {
    it('returns empty summary when dataView is undefined', () => {
        const result = buildContext(undefined, null);
        expect(result.contextText).toBe('');
        expect(result.hasSelection).toBe(false);
        expect(result.boundFieldNames).toEqual([]);
        expect(result.dimensions).toEqual({});
        expect(result.measures).toEqual({});
        expect(result.availableFilters).toEqual([]);
        expect(result.filterCount).toBe(0);
    });

    it('returns empty summary when dataView has no categorical', () => {
        const result = buildContext({} as any, null);
        expect(result.contextText).toBe('');
    });

    it('returns fallback contextText when categorical has no categories or values', () => {
        // buildContext still emits the fallback line even when no data is bound.
        const result = buildContext({ categorical: {} } as any, null);
        expect(result.contextText).toContain('No selection');
        expect(result.dimensions).toEqual({});
        expect(result.measures).toEqual({});
    });
});

// ── buildContext — dimensions ─────────────────────────────────────────────────
describe('buildContext — dimensions extraction', () => {
    it('captures all unique values up to 20 for a small set', () => {
        const dv = makeDataView([
            makeCategory('Region', '[Sales].[Region]', ['West', 'East', 'North'])
        ]);
        const result = buildContext(dv, null);
        expect(result.dimensions['Region']).toEqual(['West', 'East', 'North']);
    });

    it('deduplicates repeated dimension values', () => {
        const dv = makeDataView([
            makeCategory('Region', '[Sales].[Region]', ['West', 'East', 'West', 'East'])
        ]);
        const result = buildContext(dv, null);
        expect(result.dimensions['Region']).toEqual(['West', 'East']);
    });

    it('excludes null values from dimensions', () => {
        const dv = makeDataView([
            makeCategory('Region', '[Sales].[Region]', ['West', null, 'East', null])
        ]);
        const result = buildContext(dv, null);
        expect(result.dimensions['Region']).not.toContain(null);
    });

    it('does NOT include dimensions with more than 20 unique values (high-cardinality guard)', () => {
        const bigSet = Array.from({ length: 25 }, (_, i) => `Item${i}`);
        const dv = makeDataView([
            makeCategory('Product', '[Products].[Name]', bigSet)
        ]);
        const result = buildContext(dv, null);
        // >20 unique values → dimension is excluded from context
        expect(result.dimensions['Product']).toBeUndefined();
    });

    it('adds category name to boundFieldNames', () => {
        const dv = makeDataView([
            makeCategory('Region', '[Sales].[Region]', ['West'])
        ]);
        const result = buildContext(dv, null);
        expect(result.boundFieldNames).toContain('Region');
    });

    it('uses "Dimension" as fallback when displayName is missing', () => {
        const dv = makeDataView([{
            source: { queryName: '[T].[C]', roles: {} },
            values: ['A', 'B']
        }]);
        const result = buildContext(dv, null);
        expect(result.boundFieldNames).toContain('Dimension');
    });
});

// ── buildContext — highlights (selection) ─────────────────────────────────────
describe('buildContext — highlights', () => {
    it('sets hasSelection=true when highlights are present', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['West', 'East', 'North'])
        ]);
        const highlights = [100, null, 200];
        const result = buildContext(dv, highlights);
        expect(result.hasSelection).toBe(true);
    });

    it('only captures highlighted values in dimensions', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['West', 'East', 'North'])
        ]);
        const highlights = [100, null, 200]; // East is null → not highlighted
        const result = buildContext(dv, highlights);
        expect(result.dimensions['Region']).toEqual(expect.arrayContaining(['West', 'North']));
        expect(result.dimensions['Region']).not.toContain('East');
    });

    it('does NOT set hasSelection when highlights is empty array', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['West', 'East'])
        ]);
        const result = buildContext(dv, []);
        expect(result.hasSelection).toBe(false);
    });

    it('does NOT set hasSelection when all highlights are null', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['West', 'East'])
        ]);
        const result = buildContext(dv, [null, null]);
        expect(result.hasSelection).toBe(false);
    });
});

// ── buildContext — measures ───────────────────────────────────────────────────
describe('buildContext — measures', () => {
    it('sums numeric values into a single measure total', () => {
        const dv = makeDataView([], [
            makeValueSeries('Sales', [100, 200, 300])
        ]);
        const result = buildContext(dv, null);
        expect(result.measures['Sales']).toBe(600);
    });

    it('rounds measure totals to 2 decimal places', () => {
        const dv = makeDataView([], [
            makeValueSeries('Rate', [1.005, 2.005])
        ]);
        const result = buildContext(dv, null);
        // 1.005 + 2.005 = 3.01 after rounding
        expect(result.measures['Rate']).toBeCloseTo(3.01, 2);
    });

    it('ignores non-numeric values in measures', () => {
        const dv = makeDataView([], [
            makeValueSeries('Sales', [100, 'N/A', null, 200])
        ]);
        const result = buildContext(dv, null);
        expect(result.measures['Sales']).toBe(300);
    });

    it('does not include measure when all values are non-numeric', () => {
        const dv = makeDataView([], [
            makeValueSeries('Label', ['A', 'B', null])
        ]);
        const result = buildContext(dv, null);
        expect(result.measures['Label']).toBeUndefined();
    });

    it('adds measure name to boundFieldNames', () => {
        const dv = makeDataView([], [
            makeValueSeries('Revenue', [500])
        ]);
        const result = buildContext(dv, null);
        expect(result.boundFieldNames).toContain('Revenue');
    });

    it('skips userRole series from measures', () => {
        const dv = makeDataView([], [
            makeValueSeries('userRole', ['analyst'], { userRole: true }),
        ]);
        const result = buildContext(dv, null);
        // userRole series is a string — no numeric sum
        expect(result.measures['userRole']).toBeUndefined();
    });
});

// ── buildContext — userRole ───────────────────────────────────────────────────
describe('buildContext — dataUserRole', () => {
    it('extracts userRole from dedicated data role', () => {
        const dv = makeDataView([], [
            makeValueSeries('userRole', ['executive'], { userRole: true })
        ]);
        const result = buildContext(dv, null);
        expect(result.dataUserRole).toBe('executive');
    });

    it('lowercases the extracted role', () => {
        const dv = makeDataView([], [
            makeValueSeries('userRole', ['ANALYST'], { userRole: true })
        ]);
        const result = buildContext(dv, null);
        expect(result.dataUserRole).toBe('analyst');
    });

    it('does not extract userRole when no values', () => {
        const dv = makeDataView([], [
            makeValueSeries('userRole', [], { userRole: true })
        ]);
        const result = buildContext(dv, null);
        expect(result.dataUserRole).toBeUndefined();
    });
});

// ── buildContext — availableFilters ───────────────────────────────────────────
describe('buildContext — availableFilters', () => {
    it('builds a filter entry for each category', () => {
        const dv = makeDataView([
            makeCategory('Region', '[Sales].[Region]', ['West', 'East', 'North'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters).toHaveLength(1);
        expect(result.availableFilters[0].displayName).toBe('Region');
    });

    it('caps filter values at 25 unique entries', () => {
        const manyVals = Array.from({ length: 30 }, (_, i) => `Val${i}`);
        const dv = makeDataView([
            makeCategory('Segment', '[T].[S]', manyVals)
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].values.length).toBe(25);
    });

    it('detects "region" kind for column named Country', () => {
        const dv = makeDataView([
            makeCategory('Country', '[T].[Country]', ['US', 'UK'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].kind).toBe('region');
    });

    it('detects "time" kind for column named Year', () => {
        const dv = makeDataView([
            makeCategory('Year', '[T].[Year]', [2022, 2023])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].kind).toBe('time');
    });

    it('detects "segment" kind for column named Product Category', () => {
        const dv = makeDataView([
            makeCategory('Product Category', '[T].[ProductCategory]', ['Tech', 'Home'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].kind).toBe('segment');
    });

    it('falls back to "dimension" kind for unrecognised column names', () => {
        const dv = makeDataView([
            makeCategory('Alpha Code', '[T].[Alpha]', ['X', 'Y'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].kind).toBe('dimension');
    });

    it('parses filterTarget from bracket-notation queryName', () => {
        const dv = makeDataView([
            makeCategory('Region', '[Orders].[Region]', ['West'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].target).toEqual({ table: 'Orders', column: 'Region' });
    });

    it('parses filterTarget from dot-notation queryName', () => {
        const dv = makeDataView([
            makeCategory('Region', 'Orders.Region', ['West'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].target).toEqual({ table: 'Orders', column: 'Region' });
    });

    it('returns undefined filterTarget for single-segment queryName', () => {
        const dv = makeDataView([
            makeCategory('Region', 'Region', ['West'])
        ]);
        const result = buildContext(dv, null);
        expect(result.availableFilters[0].target).toBeUndefined();
    });
});

// ── buildContext — contextText formatting ─────────────────────────────────────
describe('buildContext — contextText', () => {
    it('starts with [Power BI Context] header', () => {
        // High-cardinality dimensions are excluded from summary.dimensions, so
        // no MANDATORY SCOPE block is prepended and [Power BI Context] remains
        // the leading line.
        const dv = makeDataView([
            makeCategory('Product', '[T].[P]', Array.from({ length: 25 }, (_, i) => `Item${i}`))
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toMatch(/^\[Power BI Context\]/);
    });

    it('shows fallback message when no dimension or measure data', () => {
        const dv = makeDataView([
            makeCategory('Product', '[T].[P]', Array.from({ length: 25 }, (_, i) => `Item${i}`))
        ]);
        const result = buildContext(dv, null);
        // High-cardinality dimension excluded → shows fallback
        expect(result.contextText).toContain('No selection');
    });

    it('includes dimension values in contextText', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['West', 'East'])
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toContain('Region: West, East');
    });

    it('truncates long dimension lists with +N more', () => {
        const dv = makeDataView([
            makeCategory('Tag', '[T].[Tag]', ['A', 'B', 'C', 'D', 'E', 'F', 'G'])
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toContain('(+2 more)');
    });

    it('formats large measure values with M suffix', () => {
        const dv = makeDataView([], [
            makeValueSeries('Revenue', [1_500_000])
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toContain('Revenue: 1.50M');
    });

    it('formats thousands with K suffix', () => {
        const dv = makeDataView([], [
            makeValueSeries('Orders', [5_500])
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toContain('Orders: 5.5K');
    });

    it('formats small values with 2 decimal places', () => {
        const dv = makeDataView([], [
            makeValueSeries('Rate', [3.14])
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toContain('Rate: 3.14');
    });
});

// ── buildContext — safeContextText (PII in data) ──────────────────────────────
describe('buildContext — PII in dimension values', () => {
    it('redacts email appearing in dimension value from safeContextText', () => {
        const dv = makeDataView([
            makeCategory('Owner', '[T].[Owner]', ['alice@company.com'])
        ]);
        const result = buildContext(dv, null);
        expect(result.safeContextText).not.toContain('alice@company.com');
        expect(result.safeContextText).toContain('[redacted-email]');
        // But contextText retains original
        expect(result.contextText).toContain('alice@company.com');
    });
});

// ── buildContext — filterCount ────────────────────────────────────────────────
describe('buildContext — filterCount', () => {
    it('counts number of dimension keys captured', () => {
        const dv = makeDataView([
            makeCategory('Region', '[T].[R]', ['West', 'East']),
            makeCategory('Segment', '[T].[S]', ['Consumer', 'Tech']),
        ]);
        const result = buildContext(dv, null);
        expect(result.filterCount).toBe(2);
    });

    it('is zero when no dimensions captured (all high-cardinality)', () => {
        const bigSet = Array.from({ length: 25 }, (_, i) => `X${i}`);
        const dv = makeDataView([
            makeCategory('Product', '[T].[P]', bigSet)
        ]);
        const result = buildContext(dv, null);
        expect(result.filterCount).toBe(0);
    });
});

// ── buildContext — boundFieldNames deduplication ──────────────────────────────
describe('buildContext — boundFieldNames', () => {
    it('deduplicates field names across categories and values', () => {
        const dv = makeDataView(
            [makeCategory('Region', '[T].[R]', ['West'])],
            [makeValueSeries('Region', [100])]
        );
        const result = buildContext(dv, null);
        // "Region" appears in both category and values — should appear once
        const regionCount = result.boundFieldNames.filter(n => n === 'Region').length;
        expect(regionCount).toBe(1);
    });
});

// ── buildContext — combined scenario ─────────────────────────────────────────
describe('buildContext — full combined scenario', () => {
    it('produces a complete, correct summary from a realistic DataView', () => {
        const dv = makeDataView(
            [
                makeCategory('Region', '[Orders].[Region]', ['West', 'East', 'South']),
                makeCategory('Year', '[Date].[Year]', [2023, 2024]),
            ],
            [
                makeValueSeries('Sales', [500_000, 750_000, 300_000]),
                makeValueSeries('Profit', [50_000, 80_000, 20_000]),
                makeValueSeries('userRole', ['manager'], { userRole: true }),
            ]
        );

        const result = buildContext(dv, null);

        expect(result.hasSelection).toBe(false);
        expect(result.dataUserRole).toBe('manager');
        expect(result.measures['Sales']).toBe(1_550_000);
        expect(result.measures['Profit']).toBe(150_000);
        expect(result.dimensions['Region']).toEqual(['West', 'East', 'South']);
        expect(result.dimensions['Year']).toEqual([2023, 2024]);
        expect(result.filterCount).toBe(2);
        expect(result.availableFilters).toHaveLength(2);
        expect(result.boundFieldNames).toEqual(
            expect.arrayContaining(['Region', 'Year', 'Sales', 'Profit'])
        );
        expect(result.contextText).toContain('[Power BI Context]');
        expect(result.contextText).toContain('Region: West, East, South');
        expect(result.contextText).toContain('Sales: 1.55M');
    });
});

// ── buildMandatoryScope ───────────────────────────────────────────────────────
describe('buildMandatoryScope', () => {
    it('returns empty string when there are no dimensions', () => {
        expect(buildMandatoryScope({})).toBe('');
    });

    it('emits the MANDATORY SCOPE header when at least one dimension is present', () => {
        const out = buildMandatoryScope({ Region: ['East', 'West'] });
        expect(out).toMatch(/^## ACTIVE FILTERS \(MANDATORY SCOPE\)/);
    });

    it('lists each dimension on its own line with values joined by commas', () => {
        const out = buildMandatoryScope({
            Region: ['East', 'West'],
            Segment: ['Consumer'],
        });
        expect(out).toContain('- Region: East, West');
        expect(out).toContain('- Segment: Consumer');
    });

    it('caps large value lists at 10 and shows +N more suffix', () => {
        const vals = Array.from({ length: 15 }, (_, i) => `V${i}`);
        const out = buildMandatoryScope({ Tag: vals });
        expect(out).toContain('(+5 more)');
        // First 10 shown
        expect(out).toContain('V0, V1, V2, V3, V4, V5, V6, V7, V8, V9');
    });

    it('does not include +N more suffix when list is exactly at cap', () => {
        const vals = Array.from({ length: 10 }, (_, i) => `V${i}`);
        const out = buildMandatoryScope({ Tag: vals });
        expect(out).not.toContain('more)');
    });

    it('tells Genie to constrain its answer to the scope', () => {
        const out = buildMandatoryScope({ Region: ['East'] });
        expect(out.toLowerCase()).toContain('constrain');
    });
});

// ── buildContext — MANDATORY SCOPE integration ────────────────────────────────
describe('buildContext — MANDATORY SCOPE block', () => {
    it('prepends the scope block before [Power BI Context] when dimensions exist', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['West', 'East'])
        ]);
        const result = buildContext(dv, null);
        expect(result.contextText).toMatch(/^## ACTIVE FILTERS \(MANDATORY SCOPE\)[\s\S]*\[Power BI Context\]/);
    });

    it('exposes mandatoryScopeText separately on the summary', () => {
        const dv = makeDataView([
            makeCategory('Region', '[S].[R]', ['East'])
        ]);
        const result = buildContext(dv, null);
        expect(result.mandatoryScopeText).toContain('## ACTIVE FILTERS (MANDATORY SCOPE)');
        expect(result.mandatoryScopeText).toContain('- Region: East');
    });

    it('leaves mandatoryScopeText empty and omits scope block when no dimensions captured', () => {
        // High-cardinality dimension is excluded from summary.dimensions,
        // so no scope block should appear.
        const dv = makeDataView([
            makeCategory('Product', '[T].[P]', Array.from({ length: 25 }, (_, i) => `Item${i}`))
        ]);
        const result = buildContext(dv, null);
        expect(result.mandatoryScopeText).toBe('');
        expect(result.contextText).not.toContain('MANDATORY SCOPE');
    });

    it('redacts PII from the scope block in safeContextText', () => {
        const dv = makeDataView([
            makeCategory('Owner', '[T].[O]', ['alice@company.com'])
        ]);
        const result = buildContext(dv, null);
        expect(result.safeContextText).toContain('MANDATORY SCOPE');
        expect(result.safeContextText).not.toContain('alice@company.com');
        expect(result.safeContextText).toContain('[redacted-email]');
    });
});

// ── buildGovernancePosture ───────────────────────────────────────────────────
describe('buildGovernancePosture', () => {
    it('returns empty string for the default Shared-PAT + UC-off posture', () => {
        const out = buildGovernancePosture({
            ucRowFiltersEnforced: false,
            ucColumnMasksEnforced: false,
            authMode: 'sharedPat'
        });
        expect(out).toBe('');
    });

    it('emits a governance block when UC row filters are enforced', () => {
        const out = buildGovernancePosture({
            ucRowFiltersEnforced: true,
            ucColumnMasksEnforced: false,
            authMode: 'sharedPat'
        });
        expect(out).toContain('## DATA GOVERNANCE POSTURE');
        expect(out).toContain('ROW FILTERS');
        expect(out).not.toContain('COLUMN MASKS');
        expect(out).toContain('shared service identity');
    });

    it('emits a governance block when UC column masks are enforced', () => {
        const out = buildGovernancePosture({
            ucRowFiltersEnforced: false,
            ucColumnMasksEnforced: true,
            authMode: 'sharedPat'
        });
        expect(out).toContain('COLUMN MASKS');
        expect(out).not.toContain('ROW FILTERS');
    });

    it('mentions OAuth on-behalf-of when authMode is oauthObo even without UC toggles', () => {
        const out = buildGovernancePosture({
            ucRowFiltersEnforced: false,
            ucColumnMasksEnforced: false,
            authMode: 'oauthObo'
        });
        expect(out).toContain('## DATA GOVERNANCE POSTURE');
        expect(out).toContain('OAuth on-behalf-of');
        expect(out).not.toContain('ROW FILTERS');
        expect(out).not.toContain('COLUMN MASKS');
    });

    it('combines all three declarations when everything is enabled', () => {
        const out = buildGovernancePosture({
            ucRowFiltersEnforced: true,
            ucColumnMasksEnforced: true,
            authMode: 'oauthObo'
        });
        expect(out).toContain('OAuth on-behalf-of');
        expect(out).toContain('ROW FILTERS');
        expect(out).toContain('COLUMN MASKS');
    });

    it('starts with a level-2 markdown heading so the renderer splits it cleanly', () => {
        const out = buildGovernancePosture({
            ucRowFiltersEnforced: true,
            ucColumnMasksEnforced: false,
            authMode: 'sharedPat'
        });
        expect(out.startsWith('## DATA GOVERNANCE POSTURE')).toBe(true);
    });
});
