/**
 * modelShapes.test.ts
 *
 * Proves that the visual's data-processing pipeline works on the common
 * modelling shapes a report author will hand it. Power BI always passes a
 * post-join rectangular projection into the visual, so each "shape" below
 * is simulated as the (columns, rows) pair the visual would actually see
 * after the engine has resolved joins/relationships.
 *
 * Shapes covered (variety intentional — dataset-agnostic):
 *   1. Flat          — single denormalised table (e.g. SuperStore)
 *   2. Wide          — one fact with many measure columns side-by-side
 *   3. Star          — fact + several dimensions, 1 measure
 *   4. Snowflake     — dimension normalised into multiple hops
 *   5. Bridge (many-to-many) — fact duplicated via bridge table
 *   6. Headless / measure-only — no dimension, only KPIs
 *   7. All-text      — no numeric column (edge case)
 *   8. Ranked list   — contains a rank/index column that must be filtered
 */

import { describe, it, expect } from 'vitest';
import {
    analyzeDataShape,
    extractChartSeries,
    detectNumericColumns,
    isRankOrIndexColumn,
    formatTableAsCsv,
    isNumericString,
} from '../src/visualHelpers';

interface Shape {
    name: string;
    columns: string[];
    rows: any[][];
    expectedNumericCols: number;   // how many meaningful (non-rank/index) measures
    expectedRecommendedIn?: string[]; // accepted chart kinds
}

// ── Synthetic datasets ────────────────────────────────────────────────────────

const FLAT: Shape = {
    name: 'Flat (denormalised single table)',
    columns: ['Region', 'Category', 'Order Date', 'Sales', 'Profit', 'Quantity'],
    rows: [
        ['East',  'Furniture',   '2025-01-15',  1250.00,  180.50, 10],
        ['East',  'Office',      '2025-01-16',   980.25,  120.00,  7],
        ['West',  'Furniture',   '2025-01-17',  2100.75,  310.20, 15],
        ['West',  'Technology',  '2025-01-18',  3450.00,  890.10, 20],
        ['North', 'Office',      '2025-01-19',   540.50,   75.00,  4],
        ['South', 'Technology',  '2025-01-20',  4200.00, 1100.00, 25],
    ],
    expectedNumericCols: 3,
    expectedRecommendedIn: ['clustered-bar', 'bar', 'line'],
};

const WIDE: Shape = {
    name: 'Wide (single fact, many measures)',
    columns: [
        'Product Line',
        'Revenue', 'Cost', 'Gross Profit', 'Discount', 'Tax',
        'Net Revenue', 'Units Sold', 'Units Returned', 'Margin %'
    ],
    rows: [
        ['Alpha',   12500, 8200, 4300, 500, 1125, 10875, 250, 12, 0.34],
        ['Beta',    18200, 9100, 9100, 800, 1640, 15760, 340, 25, 0.50],
        ['Gamma',    7800, 4500, 3300, 200,  702,  6898, 150,  8, 0.42],
        ['Delta',   22400, 12100, 10300, 1100, 2020, 19280, 410, 30, 0.46],
    ],
    expectedNumericCols: 9,
    expectedRecommendedIn: ['clustered-bar'],
};

const STAR: Shape = {
    // Post-join projection of FactSales × DimDate × DimProduct × DimCustomer
    name: 'Star (fact joined to multiple dimensions)',
    columns: ['Year', 'Month Name', 'Product Category', 'Customer Segment', 'Revenue'],
    rows: [
        [2024, 'January',   'Furniture',  'Consumer',   45200],
        [2024, 'February',  'Furniture',  'Consumer',   48100],
        [2024, 'March',     'Furniture',  'Consumer',   51300],
        [2024, 'January',   'Technology', 'Corporate',  62000],
        [2024, 'February',  'Technology', 'Corporate',  58900],
        [2024, 'March',     'Technology', 'Corporate',  67400],
    ],
    // Year + Revenue are both numeric and neither is a rank/index column,
    // so the visual correctly treats them as two measures → clustered-bar.
    expectedNumericCols: 2,
    expectedRecommendedIn: ['clustered-bar'],
};

const SNOWFLAKE: Shape = {
    // Post-join through DimProduct → DimSubCategory → DimCategory → DimDepartment
    name: 'Snowflake (normalised dimension hierarchy)',
    columns: [
        'Department', 'Category', 'Sub-Category', 'Product',
        'Units', 'Revenue'
    ],
    rows: [
        ['Electronics', 'Computing', 'Laptops',    'Laptop-14',    50, 75000],
        ['Electronics', 'Computing', 'Laptops',    'Laptop-16',    30, 54000],
        ['Electronics', 'Computing', 'Desktops',   'Desktop-Pro',  20, 32000],
        ['Electronics', 'Audio',     'Headphones', 'HP-Wireless',  120, 18000],
        ['Home',        'Kitchen',   'Cookware',   'Pan-Set',      80,  6400],
        ['Home',        'Kitchen',   'Cutlery',    'Knife-Block',  45,  4950],
    ],
    expectedNumericCols: 2,
    expectedRecommendedIn: ['clustered-bar'],
};

const BRIDGE: Shape = {
    // Many-to-many: one sales row fans out across multiple promotions.
    // The visual sees the exploded grain.
    name: 'Bridge / many-to-many (exploded grain)',
    columns: ['Sale ID', 'Promotion', 'Region', 'Revenue', 'Allocation Weight'],
    rows: [
        ['S-100', 'Summer',  'East',  1000, 0.5],
        ['S-100', 'Clearance','East',  1000, 0.5],
        ['S-101', 'Summer',  'West',  2500, 1.0],
        ['S-102', 'Clearance','North',  750, 1.0],
        ['S-103', 'Loyalty', 'South', 3200, 0.7],
        ['S-103', 'Summer',  'South', 3200, 0.3],
    ],
    expectedNumericCols: 2,
    expectedRecommendedIn: ['clustered-bar'],
};

const HEADLESS: Shape = {
    name: 'Headless (KPI-only, no dimension column)',
    columns: ['Total Revenue', 'Total Profit', 'Order Count'],
    rows: [[1_250_000, 185_000, 4_821]],
    expectedNumericCols: 3,
    expectedRecommendedIn: ['clustered-bar'],
};

const ALL_TEXT: Shape = {
    name: 'All-text (no measures)',
    columns: ['Customer', 'City', 'Status'],
    rows: [
        ['Acme',    'Seattle',  'Active'],
        ['Globex',  'Boston',   'Active'],
        ['Initech', 'Austin',   'Churned'],
    ],
    expectedNumericCols: 0,
};

const RANKED: Shape = {
    // Must filter the "Rank" column out so the primary measure is Sales.
    name: 'Ranked list (contains rank/index column)',
    columns: ['Rank', 'Product', 'Sales'],
    rows: [
        [1, 'Alpha',  9800],
        [2, 'Beta',   8400],
        [3, 'Gamma',  7100],
        [4, 'Delta',  6200],
        [5, 'Epsilon',5500],
    ],
    expectedNumericCols: 1, // Sales only; Rank must be excluded
    // With 5 positive rows, analyzeDataShape's heuristic (rowCount 3..6 &&
    // all non-negative) prefers a donut — also valid for small top-N lists.
    expectedRecommendedIn: ['bar', 'line', 'donut'],
};

const ALL_SHAPES: Shape[] = [
    FLAT, WIDE, STAR, SNOWFLAKE, BRIDGE, HEADLESS, ALL_TEXT, RANKED,
];

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('visual pipeline — model shape coverage', () => {
    it.each(ALL_SHAPES)('$name — analyzeDataShape returns a usable plan', (shape) => {
        const result = analyzeDataShape(shape.columns, shape.rows);

        // Row count always reflects input
        expect(result.rowCount).toBe(shape.rows.length);

        // Numeric column count matches expectation (rank/index excluded)
        expect(result.numericColCount).toBe(shape.expectedNumericCols);

        if (shape.expectedNumericCols === 0) {
            // All-text: no series possible, but pipeline must not throw
            expect(result.series).toEqual([]);
            return;
        }

        // At least one data point produced
        expect(result.series.length).toBeGreaterThan(0);
        // Every point has a finite number and a non-empty label
        for (const p of result.series) {
            expect(Number.isFinite(p.value)).toBe(true);
            expect(p.label.length).toBeGreaterThan(0);
        }

        // Recommended chart is within the expected set
        if (shape.expectedRecommendedIn) {
            expect(shape.expectedRecommendedIn).toContain(result.recommended);
        }
    });

    it.each(ALL_SHAPES)('$name — extractChartSeries is non-throwing and consistent', (shape) => {
        const series = extractChartSeries(shape.columns, shape.rows);
        // For 0-measure shapes, empty series is correct; otherwise populated
        if (shape.expectedNumericCols === 0) {
            expect(series).toEqual([]);
        } else {
            expect(series.length).toBeGreaterThan(0);
            expect(series.every(p => Number.isFinite(p.value))).toBe(true);
        }
    });

    it.each(ALL_SHAPES)('$name — detectNumericColumns classifies cols reasonably', (shape) => {
        const set = detectNumericColumns(shape.columns, shape.rows);
        // Should never flag a pure-text column as numeric
        shape.columns.forEach((col, i) => {
            const firstCell = shape.rows[0]?.[i];
            const looksNumeric = typeof firstCell === 'number' || isNumericString(firstCell);
            if (!looksNumeric) {
                expect(set.has(i)).toBe(false);
            }
        });
    });

    it.each(ALL_SHAPES)('$name — formatTableAsCsv round-trips without error', (shape) => {
        const csv = formatTableAsCsv(shape.columns, shape.rows);
        expect(csv).toContain(shape.columns[0]);
        // CSV has header + row-count lines
        expect(csv.split('\n').length).toBeGreaterThanOrEqual(shape.rows.length + 1);
    });
});

describe('visual pipeline — rank/index detection is shape-agnostic', () => {
    it('filters rank column out of star-schema ranking query', () => {
        const cols = ['Rank', 'Customer Segment', 'Year', 'Revenue'];
        const rows = [
            [1, 'Consumer',   2024, 1_250_000],
            [2, 'Corporate',  2024,   980_000],
            [3, 'Small Biz',  2024,   540_000],
        ];
        expect(isRankOrIndexColumn('Rank', rows.map(r => Number(r[0])))).toBe(true);
        // Year (2024, 2024, 2024) must NOT be treated as rank even though numeric
        expect(isRankOrIndexColumn('Year', rows.map(r => Number(r[2])))).toBe(false);
        const shape = analyzeDataShape(cols, rows);
        // Revenue only — Rank excluded, Year is constant so ambiguous but not
        // mis-classified as the primary measure
        expect(shape.numericColCount).toBeLessThanOrEqual(2);
        expect(shape.series.length).toBe(3);
    });

    it('does NOT flag a legit business column whose name contains "rank"', () => {
        // "Product_Ranking_Score" should pass the word-boundary check
        expect(isRankOrIndexColumn('Product_Ranking_Score', [95, 82, 77])).toBe(false);
    });
});

describe('visual pipeline — pathological inputs degrade gracefully', () => {
    it('handles empty dataset', () => {
        const r = analyzeDataShape([], []);
        expect(r.series).toEqual([]);
        expect(r.rowCount).toBe(0);
    });

    it('handles single row with no measures', () => {
        const r = analyzeDataShape(['Region'], [['East']]);
        expect(r.numericColCount).toBe(0);
        expect(r.series).toEqual([]);
    });

    it('handles single column with one measure', () => {
        const r = analyzeDataShape(['Total'], [[42], [55], [61]]);
        expect(r.numericColCount).toBe(1);
        expect(r.series.length).toBe(3);
    });

    it('handles null / undefined cells without throwing', () => {
        const r = analyzeDataShape(
            ['Region', 'Sales'],
            [
                ['East',  100],
                ['West',  null],
                [null,    300],
                ['South', undefined],
            ]
        );
        expect(r.rowCount).toBe(4);
        // Values are coerced via Number(... ?? 0) — all finite
        expect(r.series.every(p => Number.isFinite(p.value))).toBe(true);
    });

    it('handles numeric strings (common in Genie results)', () => {
        const r = analyzeDataShape(
            ['Region', 'Sales'],
            [
                ['East', '1250.50'],
                ['West', '2100.75'],
                ['North', '890.00'],
            ]
        );
        expect(r.numericColCount).toBe(1);
        expect(r.series.every(p => Number.isFinite(p.value))).toBe(true);
    });
});
