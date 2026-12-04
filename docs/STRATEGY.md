# Moonshot Relay v2 전환 전략 및 M1 실행 계획서

> **권위 문서 (SOT)**: 본 전략서의 최상위 헌법과 책임 경계는 [SOT.md](./SOT.md)를 따른다.
> **최상위 기준**: "실패를 막는 방어 규칙이 충분한가"가 아니라, **"모델(코딩 워커와 Jev 판단 모듈)이 정확한 사실을 받고, 판단하고, 행동하고, 다시 관측할 수 있는가"** 이다.

---

## 1. 핵심 책임 구조 (`Fact Collection → Jev Judge → Thin Orchestrator`)

v1의 비대화 원인(오류별 예외 분기, 회고 스키마 간섭, 정적 추측 fallback, 고정 전환 공식, 중복 프롬프트 조립)을 원천 차단하고, 기존 저장소 내부의 부분 리팩터링이 아니라 **`main` 자체를 순수 v2 단독 구성으로 전환**해 아래 책임 구조만 남긴다.

| 계층 | 책임 | 핵심 계약 |
| :--- | :--- | :--- |
| **1. 팩트 수집** | 실행·Git·검증·문맥의 객관적 사실만 왜곡 없이 수집 | `js-yaml` 표준 파서, `git status --porcelain=v1 -z -uall`, `turn.error`, `contextTokens`, `independentBoundary`, Windows 타임아웃 `processSettled`, 검증 전후 트리 무변경 사실 수집(자동 커밋 금지) |
| **2. 코딩 워커** | 전용 Worktree에서 구현·디버깅에 집중 | 행동 최소 신호 `WorkerSignal` (`continue \| ready \| question`, `summary`). 형식 불일치여도 시도 커밋 보존 후 `rawMessage`와 변경 사실을 Jev에 전달 |
| **3. Jev 판단 모듈** | 슬라이스 내 `continue`와 검증 통과 외 모든 실패·모호·`question` 검토·슬라이스 전환·재개 판단 | `src/core/jev-judge.ts` (읽기 전용 `sandbox: 'read-only'`), 행동별 태그드 유니온 `JevDecision` (`continue_session \| new_session(keep/restore_checkpoint) \| ask_user \| pause_blocked`). 근거 없는 정적 복원 판단 금지, 교체 가능한 `RetryPolicy` 적용 |
| **4. 얇은 오케스트레이터** | 공통 `RunContext` 조립, 단일 모델 호출 예산 경계, 통일 정착 규칙, Jev 결정 집행 | Worktree 격리·안전 랜딩·`HEAD^{tree}` 일치, 실시간·`resume` 통일 정착 규칙(`--confirm-settled`), 코딩 워커·Jev 공유 `ModelGateway` 예산 경계, Host 검증 명령 소유 |

---

## 2. 단일 관측 · Jev 판단 · 실행 루프

```mermaid
flowchart TD
    Init["작업 시작 / 재개"] --> SettleGate{"통일 정착 확인\n(원장 in_flight · settled · 미기록 변경)"}
    SettleGate -- "종료 불명확 & --confirm-settled 없음" --> ReadOnlyInspect["쓰기·복원 차단\n공유 ModelGateway → 읽기 전용 Jev 조사·보고"]
    ReadOnlyInspect --> HaltUnsettled["물리 안전 정지 (halted_unsettled)\n--confirm-settled 확인 대기"]
    SettleGate -- "종료 확인됨 (또는 --confirm-settled)" --> PreserveDirty["미기록 변경이 있으면 시도 커밋 보존"]
    PreserveDirty --> Budget{"공유 모델 호출 예산 경계\n(ModelGateway — 워커·Jev·재시도 공통)"}

    Budget -- "예산 초과" --> HaltBudget["예산 종료 보고"]
    Budget -- "예산 여유" --> Dispatch["코딩 워커 실행 (Codex WorkerAdapter)\nWorkerSignal 요청 + 공통 RunContext"]

    Dispatch --> LiveSettle{"실시간 종료 정착\n(turnSettled)"}
    LiveSettle -- "false (미확인)" --> HaltUnsettled
    LiveSettle -- "true" --> CommitAttempt["전용 브랜치에 시도 커밋 보존\n(attemptCommitSha, 새 파일 포함)"]

    CommitAttempt --> Route{"실행 결과 분기"}
    Route -- "status=continue" --> Budget
    Route -- "status=question" --> JevBudget
    Route -- "워커 오류 / 형식 불일치 / 모호 응답" --> JevBudget
    Route -- "status=ready" --> VerifySlice["Host 슬라이스 필수 검증\n(processSettled + 전후 트리 무변경 확인)"]

    VerifySlice -- "processSettled=false" --> HaltUnsettled
    VerifySlice -- "실패 / 타임아웃 / 검증 중 트리 변조" --> JevBudget
    VerifySlice -- "통과 & 트리 무변경" --> MarkCP["슬라이스 완료 수용\nverifiedCheckpointSha = attemptCommitSha"]

    MarkCP --> MoreSlices{"남은 슬라이스?"}
    MoreSlices -- "Yes (슬라이스 전환 경계)" --> JevBudget
    MoreSlices -- "No (execution_phase=final_gate)" --> FinalGate["최종 완료 검증 게이트\n(중단 재개 시 여기로 직접 복귀)"]

    FinalGate -- "processSettled=false" --> HaltUnsettled
    FinalGate -- "실패 / 타임아웃 / 검증 중 트리 변조" --> JevBudget
    FinalGate -- "통과 & 트리 무변경" --> Land["HEAD^{tree} 일치 확인 후 스쿼시 & 안전 랜딩 → COMPLETE"]

    JevBudget{"공유 모델 호출 예산 경계\n(ModelGateway)"} -- "예산 초과" --> HaltBudget
    JevBudget -- "예산 여유" --> JevJudge["Jev 판단 모듈 (jev-judge.ts, read-only)\n실패·question·슬라이스 전환(contextTokens·independentBoundary)·재개 조사\n(교체 가능 RetryPolicy, 정적 복원 fallback 금지)"]

    JevJudge --> JevOk{"판단 결과 수신?"}
    JevOk -- "정책 재시도 후에도 불능" --> PauseJudge["변경 보존 일시정지 (paused_judge_unavailable)\nresume 시 재판단부터 재개"]
    JevOk -- "JevDecision 수신" --> Act{"JevDecision.action"}

    Act -- "ask_user" --> AskUser["사용자 질문 대기 (paused_clarification)\nresume --answer"]
    Act -- "pause_blocked" --> PauseBlocked["외부 차단 일시정지 (paused_blocked)\nresume 가능"]
    Act -- "continue_session" --> ApplySame["현재 세션·변경 유지 + directive 주입"] --> Budget
    Act -- "new_session" --> RestoreChoice{"workspace"}
    RestoreChoice -- "keep" --> ApplyNew["조건부 메모 기록 + 새 스레드 + 공통 RunContext"] --> Budget
    RestoreChoice -- "restore_checkpoint" --> ResetGit["git reset --hard (verifiedCheckpointSha ?? startBaselineSha)\n(실패 시도 커밋은 git ref로 보존)"] --> ApplyNew
```

---

## 3. 단계별 전환 및 구현 실행 계획 (`Archive → main v2 전환 → 새 src/ 선택적 이식`)

본 계획은 기존 v1 저장소 내부에서 `src/v2/`를 유지·슬림화하는 계획이 아니다. **기존 버전과 현행 M1 프로토타입을 각각 영구 보존한 뒤, `main`을 순수 v2 단독 저장소로 전환하고 새 `src/`에 필요한 구현만 선택적으로 이식**한다. 기존 v1 Kernel의 빌드·검증·완료 절차는 승계하지 않는다.

### Phase 0: 기존 자산 보존 및 `main`의 순수 v2 전용 전환
1. **현행 `main` 영구 보존**: 현재 `main` (`9366e322`)을 브랜치와 태그 `archive/v1-final`로 보존한다.
2. **현행 M1 프로토타입 영구 보존**: 현재 `feat/relay-v2-m1` 브랜치를 브랜치와 태그 `archive/v2-m1-prototype`으로 보존한 뒤 임시 Worktree(`.moonshot-relay/worktrees/relay-v2-m1`)를 정리한다.
3. **`main`의 v1 추적 자산 제거**: `main`에서 기존 v1 추적 파일(`src/`, `scripts/`, `skills/`, `agents/`, `rules/`, `tools/`, `package/`, `kernel/`, `schemas/`, `catalog/`, `templates/`, 구 300여 개 `tests/`, `tsconfig.*.json`, 구 루트 설치 스크립트 등)을 `git rm`으로만 제거한다.
   - **로컬 보존 불변식**: `.claude/`, `.codex/`, `.agents/`, `.moon-relay/`, `.moonshot-relay/` 등 로컬 gitignored 디렉터리는 절대 삭제하지 않는다 (`git clean -fdx` 금지).
   - **원격 반영 보류**: 원격 `git push`는 사용자가 별도로 명시할 때까지 수행하지 않는다.
4. **순수 v2 루트 골격 구성**: 기존 Kernel의 커스텀 빌드(`tools/build/bootstrap.mjs`, `package/source-layout.json`)·검증 계약·완료 절차를 일절 승계하지 않고, 표준 `tsc` + Node 24 (`node --test`, 내장 `node:sqlite`) 기반의 단독 루트(`package.json`, `tsconfig.json`, `AGENTS.md`, `README.md`, `docs/SOT.md`, `docs/STRATEGY.md`)를 구성한다.

### Phase 1: 새 `src/`로의 선택적 기반 이식 및 경량 코어 구현

#### `archive/v2-m1-prototype`에서 선택적으로 이식할 기반 사실 무결성 6건
- `js-yaml` 표준 파서 및 fail-closed 검증 계약 로더 (`src/contracts/task-contract.ts`)
- `git status --porcelain=v1 -z -uall` 무손실 경로 파싱 및 스쿼시 전후 `HEAD^{tree}` 일치 검증 (`src/workspace/run-worktree.ts`)
- 다른 Worktree에 체크아웃된 타깃 브랜치 갱신 거절 및 완료 후 `resume --land` (`src/workspace/run-worktree.ts`, `src/core/loop-runner.ts`)
- `turn.error` 보존, 사전 `AbortSignal` 즉시 차단, 하드코딩 기본 모델 제거 및 `model`/`effort` 원장 계승 (`src/adapters/codex-adapter.ts`, `src/storage/run-store.ts`)
- Windows 검증 타임아웃 파이프 분리 및 `processSettled` 사실 수집 (`src/core/fact-collector.ts`)
- `finalGate` 단계(`execution_phase`) 원장 보존 및 직접 재개 (`src/storage/run-store.ts`, `src/core/loop-runner.ts`)

#### 비대화 요소를 배제하고 새로 정렬할 v2 모듈
1. **워커 계약 (`src/contracts/worker-contract.ts`)**
   - 회고 배열 스키마(`WorkerExplanation`)를 이식하지 않고 행동 최소 신호 `WorkerSignal` (`continue | ready | question`, `summary`)로 단순화한다.
   - 스키마 불일치 시에도 시도 커밋을 유지하고 `rawMessage`와 Git 변경 사실을 Jev 판단 모듈에 전달한다.
2. **교체 가능 정책 인터페이스 (`src/contracts/policy.ts`)**
   - 오류별 분류(`classifyPostTurnRoute`, `classifyPostVerificationFailure`, `AMBIGUOUS_RUNTIME_PATTERN`, `confirmedEnvErrorCodes`, `consecutiveFailures`)와 고정 토큰 전환 공식(`shouldHandoffAfterSlice`)을 이식하지 않는다.
   - 예산 설정(`BudgetPolicy`)과 교체 가능한 `RetryPolicy` · `SessionTransitionPolicy` 인터페이스만 정의한다. 기본 `SessionTransitionPolicy`는 슬라이스 내부 `continue`는 즉시 진행시키고, 슬라이스 전환 경계에서는 관측된 `contextTokens` · `independentBoundary`를 Jev에 전달해 세션 유지/전환을 결정하게 한다.
3. **공유 모델 호출 예산 경계 (`src/core/model-gateway.ts`)**
   - 코딩 워커 턴과 Jev 판단 호출(재시도 포함)이 모두 통과하는 단일 실행·예산 확인 경계를 구현한다.
4. **Jev 판단 모듈 (`src/core/jev-judge.ts`)**
   - `DefaultFailureDiagnoser` 정적 복원 추측 fallback을 이식하지 않는다.
   - 읽기 전용(`sandbox: 'read-only'`) 조사 후 행동별 태그드 유니온 `JevDecision` (`continue_session | new_session(keep/restore_checkpoint) | ask_user | pause_blocked`)을 반환하며, 실패·모호·워커 `question` 선행 검토·슬라이스 전환·미정착 재개 조사를 일원화한다.
5. **단일 공통 문맥 (`src/core/run-context.ts`)**
   - 초기 실행·슬라이스 전환·피벗·Jev 판단이 모두 하나의 `RunContext` 렌더러(작업 계약·Git 기준점·관측 사실·`contextTokens`·`independentBoundary`·`ConditionalNote`·현재 지시)를 공유한다.
6. **얇은 오케스트레이터·원장·CLI (`src/core/loop-runner.ts`, `src/storage/run-store.ts`, `src/cli/relay.ts`)**
   - 검증 중 자동 커밋·재검증(`commitPostVerificationChanges`, `runChecksAndSyncMutations`)과 별도 호스트 `EnvRecoverer` 훅을 이식하지 않는다 (검증 중 트리 변조 시 `verification_mutated_worktree` 사실과 변경 경로를 Jev에 전달).
   - 원장에 실행 중(`in_flight_attempt_id`) 상태를 기록해 실시간 실행과 `resume`에 동일한 정착 규칙을 적용한다. 종료가 확인된 경우에만 미기록 변경을 보존 커밋 후 진행하고, 종료가 불명확하면 쓰기·복원을 차단한 채 읽기 전용 Jev 조사 결과만 보고하며 `--confirm-settled`가 명시될 때만 쓰기 재개를 허용한다.

### Phase 2: `관측 → Jev 판단 → 실행 → 재관측` 검증 (`tests/`)
- 표준 `npm run typecheck && npm test` (`tsc --noEmit` + `node --test`)만으로 전체 검증을 완결한다.
- 검증 범위:
  - 계약·표준 YAML 파서(`js-yaml`) fail-closed 검증
  - Worktree 무손실 경로, 스쿼시 `HEAD^{tree}` 일치, 타 Worktree 랜딩 거절, `resume --land`
  - Codex 어댑터 `turn.error`, 사전 `AbortSignal`, `model`/`effort` 계승, 읽기 전용 구조화 턴
  - 공유 `ModelGateway` 예산 경계 (워커 턴 + Jev 호출 + 재시도 통합 계수)
  - Jev 루프 E2E: 슬라이스 전환 시 Jev의 세션 유지/전환 선택, `WorkerSignal.question`의 Jev 자체 해결 및 `ask_user` 전환, 검증 변조(`verification_mutated_worktree`) 복구, 미정착 `resume` 시 읽기 전용 Jev 조사 후 `--confirm-settled` 쓰기 재개, Jev 일시 오류 재시도 및 변경 보존 일시정지(`paused_judge_unavailable`)

---

## 4. 목표 저장소 구조 (`main` v2 전용 루트)

```text
moonshot-relay/
├── AGENTS.md                       # v2 전용 에이전트 TOC
├── README.md                       # v2 개요 및 실행 방법
├── package.json                    # 표준 tsc + Node 24 (js-yaml 최소 의존, v1 커스텀 빌드 제거)
├── tsconfig.json                   # strict ESM TypeScript 설정 (dist/ 출력)
├── docs/
│   ├── SOT.md                      # Moonshot Relay v2 최상위 헌법 (Source of Truth)
│   └── STRATEGY.md                 # 전환 전략 및 실행 계획서
├── src/
│   ├── contracts/
│   │   ├── task-contract.ts        # SOT · ExecPlan · verification-contract (js-yaml, fail-closed)
│   │   ├── worker-contract.ts      # WorkerTurnOutcome(사실) + 행동 최소 WorkerSignal
│   │   └── policy.ts               # BudgetPolicy + 교체 가능 RetryPolicy · SessionTransitionPolicy
│   ├── workspace/
│   │   └── run-worktree.ts         # 전용 Worktree, git -z 경로, 시도 커밋, 선택 복원, 트리 일치 스쿼시, 안전 랜딩
│   ├── adapters/
│   │   └── codex-adapter.ts        # Codex App-Server 워커 + 읽기 전용 구조화 턴, turnSettled/turn.error/pre-abort
│   ├── core/
│   │   ├── fact-collector.ts       # Host 검증 명령 실행, Windows 타임아웃 파이프 분리(processSettled)
│   │   ├── run-context.ts          # 단일 공통 문맥(RunContext) 조립기
│   │   ├── model-gateway.ts        # 워커·Jev·재시도 공유 단일 모델 호출 예산 경계
│   │   ├── jev-judge.ts            # Jev 판단 모듈 (태그드 유니온 JevDecision, read-only 조사)
│   │   └── loop-runner.ts          # 얇은 결정론적 오케스트레이터 (통일 정착 + Observe → Jev → Act)
│   ├── storage/
│   │   └── run-store.ts            # node:sqlite WAL (runs, in_flight_attempt_id, slices, attempts, verifications)
│   └── cli/
│       └── relay.ts                # run / resume [--confirm-settled] [--answer] [--land] / status 진입점
└── tests/                          # v2 단위·통합·E2E 검증 스위트 (node --test)
```

---

## 5. 후속 마일스톤 (M2 → M4)
- **M2**: 다중 작업(Multi-Task) 격리, 무잠금 선행 통합 + 직렬 최종 반영 랜딩 큐, Claude 워커 어댑터.
- **M3**: 변경분 기준 아키텍처 피트니스 및 작업별 선택 검증 연결.
- **M4**: 실측 실행 데이터 기반 `SessionTransitionPolicy` · `RetryPolicy` 기본 정책 고도화 및 최소 온디맨드 스킬 정리.
