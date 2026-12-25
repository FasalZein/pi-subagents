---
name: verify
description: "How to check a change to pi-subagents on this Mac: install in a fresh worktree, unset inherited PI_SUBAGENT_* variables, run one test file, tsc, and when to run the full suite (about 50 minutes under load). Use before you call a change here done. Local notes; AGENTS.md is the maintainer's contract and wins."
---

# Verify a pi-subagents change

AGENTS.md (Commands, Live checks) is the contract. This adds what was seen on this Mac.

## A fresh worktree

A worktree has no `node_modules`. Install from the lockfile first, or tsc and the Hegel tests fail on a missing `@hegeldev/hegel`:

```sh
bun install --frozen-lockfile    # about 2 s from the cache
```

## Unset PI_SUBAGENT_* first

A subagent's shell inherits `PI_SUBAGENT_*` variables, and the launch-env and wiring suites can fail on them. Unset them all for every test run, in this exact form (leave the `$(...)` unquoted):

```sh
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') node --test ...
```

`env -u PI_SUBAGENT_*` does not work: `env` takes no pattern.

## One test file

```sh
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') \
  node --test --test-reporter=spec --test-timeout=300000 test/subagents-wiring.test.ts
```

It ends with `ℹ fail 0` (35 tests, about 15 s). Tests live beside their subject in `src/<area>/test/`, or in `test/` when they span areas.

## Types

```sh
npx tsc --noEmit    # no output, exit 0; about 6 s
```

## Full suite

`npm test` runs every `test/**/*.test.ts` and `src/**/test/*.test.ts`: about 4900 tests, 52 minutes at a load near 90. `npm run verify` adds lint, format, dead code and size first. AGENTS.md says to run it alone on the machine. On this loaded Mac run it once per batch, not per edit, and with the variables unset.

In that run about 48 tests failed. Most fail the same way before the merge and alone (macOS `/private/var` temp paths, `test/vf/delivery-protocol.test.ts`, `test/tooling/pi-free-zone.test.ts` and others), and many files that time out in the full run pass alone. Sorted list: `~/.pi/artifacts/relay-agent-20261225-0151/reports/v3-dev-merge/REPORT.md`. Before you blame your change, run the failing file alone, on your branch and on its base.

## Live checks

The unit tests' fake herdr-core is no proof for runtime changes (launch, wait, timeouts, resume). AGENTS.md "Live checks" says how; the live scripts need a model the user names.
