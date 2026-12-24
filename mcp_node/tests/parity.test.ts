// The port must answer exactly like the Python code: tests/parity/expected.json is written by run_py.py.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runScenarios } from "./parity/run_ts.js";

const here = new URL("./parity/", import.meta.url);
const scenarios = JSON.parse(readFileSync(new URL("scenarios.json", here), "utf8"));
const expected = JSON.parse(readFileSync(new URL("expected.json", here), "utf8"));

test("same outputs as the Python code", async () => {
  const got = await runScenarios(scenarios);
  for (const [name, ops] of Object.entries(scenarios) as [string, [string, unknown][]][]) {
    ops.forEach(([op], i) => {
      assert.deepStrictEqual(got[name][i], expected[name][i], `${name} #${i} (${op})`);
    });
  }
});
