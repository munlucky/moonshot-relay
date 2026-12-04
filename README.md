# Moonshot Relay v2

Lightweight autonomous execution harness centered on **Fact Collection → Jev Judgment Module → Thin Deterministic Orchestrator**.

See [docs/SOT.md](./docs/SOT.md) for constitutional principles and [docs/STRATEGY.md](./docs/STRATEGY.md) for the architecture and execution loop.

## Requirements

- Node.js `>=24` (uses built-in `node:sqlite` and `node:test`)
- Git `>=2.30`

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## CLI Usage

```bash
# Start a new run against a target repository and contract directory (SOT.md, ExecPlan.md, verification-contract.yaml)
npm run relay -- run --repo <dir> --contract <dir> [--state-dir <dir>] [--run-id <id>] [--model <id>] [--effort <level>] [--land] [--target-branch <branch>] [--json]

# Resume a paused or halted run
npm run relay -- resume --run-id <id> [--state-dir <dir>] [--answer <text>] [--confirm-settled] [--model <id>] [--effort <level>] [--land] [--json]

# Inspect run status
npm run relay -- status [--run-id <id>] [--state-dir <dir>] [--json]
```
