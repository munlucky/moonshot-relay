# Moonshot Relay v2 Agent TOC

Moonshot Relay v2 is a standalone, minimal-scaffolding autonomous execution harness built on:

**`Fact Collection → Jev Judgment Module → Thin Deterministic Orchestrator`**

## Constitutional Authority

- [docs/SOT.md](./docs/SOT.md) — 최상위 헌법, 책임 분리, 최소 코드 경계, 경량 데이터 계약, Anti-Bloat Gate.
- [docs/STRATEGY.md](./docs/STRATEGY.md) — 전환 전략, 실행 루프, 모듈 구조 및 마일스톤.
- [docs/solutions/](./docs/solutions/README.md) — 반복 함정·설계 결정의 온디맨드 해결 지식 (상시 로드 금지; 계획·리뷰 시 `rg`로 태그 검색).

## Canonical Source Layout

- `src/contracts/` — 작업 계약(`task-contract.ts`), 코딩 워커 최소 신호(`worker-contract.ts`), 교체 가능 예산·재시도·세션 전환 정책(`policy.ts`).
- `src/workspace/` — 전용 Worktree 격리, 무손실 경로(`git -z`), 시도 커밋 보존, 선택 복원, 트리 해시 일치 스쿼시 및 안전 랜딩(`run-worktree.ts`).
- `src/adapters/` — Codex App-Server 어댑터 및 읽기 전용 구조화 턴 실행기(`codex-adapter.ts`).
- `src/core/` — Host 검증 팩트 수집(`fact-collector.ts`), 단일 공통 문맥(`run-context.ts`), 워커·Jev·재시도 공유 예산 경계(`model-gateway.ts`), 태그드 유니온 Jev 판단 모듈(`jev-judge.ts`), 얇은 오케스트레이터(`loop-runner.ts`).
- `src/storage/` — `node:sqlite` WAL 실행 원장(`run-store.ts`).
- `src/install/` — 하네스 런타임 및 4개 에이전트 계정루트 동기화(`account-root-sync.ts`).
- `src/cli/` — `relay` CLI 진입점(`relay.ts`).
- `profiles/account-root/` — Antigravity·Codex·Claude·Qwen 공용 전역 가드레일·커밋 정책 SSOT.
- `tests/` — 표준 `node --test` 기반 단위·통합·E2E 검증 스위트.

## Runtime & Build Commands

- Node.js `>=24` (built-in `node:sqlite` and `node:test`), standard `tsc` build to `dist/`.
- Shared runtime state home: `MOONSHOT_RELAY_HOME` (fallback `MOON_RELAY_HOME`, default `~/.moonshot-relay`).
- Verification commands:
  - `npm ci`
  - `npm run typecheck`
  - `npm run build`
  - `npm test`

## Historical Archives

- Legacy v1 final snapshot: branch/tag `archive/v1-final` (`9366e322`).
- Initial v2 M1 prototype: branch/tag `archive/v2-m1-prototype` (`a46fe524`).
