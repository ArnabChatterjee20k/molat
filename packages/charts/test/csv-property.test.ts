import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { ChartError, readCsv, readCsvRows, tableFromCells, writeCsv, writeCsvRows } from "../src/index.ts";

// Cells built from the characters that matter to CSV, plus anything else.
const cell = fc.oneof(
  fc.string({ unit: fc.constantFrom(",", ";", "\t", "|", '"', "\r", "\n", "'", "=", "+", "-", "@", " ", "a", "1", ".", "%", "$", "﻿") , maxLength: 12 }),
  fc.string({ maxLength: 12 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map(String),
);

describe("CSV properties", () => {
  it("reads back exactly the rows it wrote", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }).chain((width) => fc.array(fc.array(cell, { minLength: width, maxLength: width }), { minLength: 1, maxLength: 8 })), (rows) => {
        // Rows whose only cell is empty are written as "" so they survive; wider all-empty rows keep their separators.
        expect(readCsvRows(writeCsvRows(rows))).toEqual(rows);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("parse(write(table)) gives the same table", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }).chain((width) => fc.array(fc.array(cell, { minLength: width, maxLength: width }), { minLength: 1, maxLength: 8 })),
        fc.constantFrom(".", ",") as fc.Arbitrary<"." | ",">,
        (rows, preferredDecimal) => {
          // A table that prefers decimal commas, as from a ";" file, keeps its convention too.
          const table = tableFromCells(rows, { header: true, preferredDecimal });
          expect(readCsv(writeCsv(table), { header: true })).toEqual(table);
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  it("throws nothing but ChartError on any text", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 200 }), fc.string({ unit: fc.constantFrom(",", '"', "\n", "\r", ";", "a", "1", "-"), maxLength: 200 })), (text) => {
        try {
          readCsv(text, { limits: { maxColumns: 20, maxCellLength: 50 } });
        } catch (error) {
          expect(error).toBeInstanceOf(ChartError);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
