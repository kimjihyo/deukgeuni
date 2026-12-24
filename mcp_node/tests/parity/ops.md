# Parity scenarios

`scenarios.json` lists scenarios: each starts from a fresh user seeded from `templates/` and runs ops in order.
`run_py.py` runs them on the Python code (scripts/wlcore) and writes `expected.json`; `tests/parity.test.ts`
runs the same ops on the TypeScript port and compares every output, error message and table.

    python3 mcp_node/tests/parity/run_py.py      # after changing a scenario or the Python code

Op: `[name, {args}]`. An op's result is its text, or `ERR: <message>` when it raised a ValidationError/ValueError.
