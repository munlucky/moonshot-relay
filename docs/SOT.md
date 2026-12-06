# Moonshot Relay v2 Source of Truth (SOT)

> **최상위 헌법 기준 (Constitutional Criterion)**
> 모든 설계·구현·리뷰의 기준은 **"실패를 막는 방어 규칙이 충분한가"** 가 아니라,
> **"모델(코딩 워커와 Jev 판단 모듈)이 정확한 사실을 받고, 판단하고, 행동하고, 다시 관측할 수 있는가"** 이다.

---

## 1. 최소 스캐폴딩 원칙 (Minimal Scaffolding)

1. **절차 간섭 금지**: 모델의 탐색·설계·디버깅 사고 순서를 강제하는 다단계 프롬프트 규약, 회고 스키마, 코드 분기 기반 상태 추론을 두지 않는다.
2. **오류별 방어 분기 금지**: 특정 오류 이름·정규식·파일 확장자·반복 횟수에 따라 해결 전략을 하드코딩하지 않는다. 실패·모호·전환·재개 시 무엇을 할지는 **Jev 판단 모듈**이 실제 관측 사실을 바탕으로 동적으로 결정한다.
3. **근거 없는 복원 판단 금지**: 판단 호출이 실패했을 때 정적 규칙으로 `git reset --hard` 같은 복원 결정을 생성하지 않는다.
4. **행동 최소 출력 및 교체 가능 정책**: 출력은 선택한 행동 집행에 필요한 최소 정보로 구성하며, 재시도와 세션 전환 정책 인터페이스는 교체 가능하게 둔다.
5. **실증 기반 최소 확장**: 정적 경계나 새 기능은 실제 실행에서 반복적으로 입증된 구조적 한계가 있을 때만 최소한으로 추가한다. 결함이 발견되면 새 방어 분기를 덧대기 전에 **중복 책임이나 불필요한 정적 간섭을 제거해 해결할 수 있는지** 먼저 검토한다.

---

## 2. 책임 분리 (`Fact Collection → Jev Judge → Thin Orchestrator`)

| 계층 | 담당 모듈 (`src/`) | 유일한 책임 | 금지 사항 |
| :--- | :--- | :--- | :--- |
| **1. 팩트 수집** | `src/core/fact-collector.ts`, `src/workspace/run-worktree.ts`, `src/adapters/codex-adapter.ts` | 실행 결과(`WorkerTurnOutcome`), `turn.error`, 문맥 사용량(`contextTokens`), 독립 작업 경계(`independentBoundary`), 무손실 변경 경로(`git status --porcelain=v1 -z -uall`), 검증 종료코드·출력·타임아웃·프로세스 정착(`processSettled`)·검증 전후 트리 변조 여부를 왜곡 없이 수집·전달 | 실패를 숨기거나 빈 검증을 통과 처리하는 행위, 검증 단계에서 코드를 자동 수정·자동 커밋하는 행위 |
| **2. 코딩 워커** | `src/contracts/worker-contract.ts`, `src/adapters/codex-adapter.ts` | 전용 Worktree 안에서 코드를 읽고 구현·수정·디버깅한 뒤 행동 신호(`WorkerSignal`)를 반환 | 매 턴 회고록(접근·결정·가정 배열) 강제 제출, 응답 형식 불일치를 이유로 유효한 작업 결과(시도 커밋)를 폐기하는 행위 |
| **3. Jev 판단 모듈** | `src/core/jev-judge.ts` | 슬라이스 내 연속 진행(`continue`)과 객관 검증 통과 외의 **모든 실패·모호·워커 질문 검토(`question`)·슬라이스 전환·재개 판단·최종 완료 수용 검토(`final_acceptance_review`)** 를 전담. 작업 트리를 읽기 전용(`sandbox: 'read-only'`)으로 조사해 행동별 최소 유니온(`JevDecision`)을 반환 | 근거 없는 정적 복원 판단 생성, 불가능한 행동·복원 조합 표현, `final_acceptance_review` 외 단계에서의 `approve_completion` 반환 |
| **4. 얇은 결정론적 오케스트레이터** | `src/core/loop-runner.ts`, `src/core/model-gateway.ts`, `src/core/run-context.ts`, `src/storage/run-store.ts`, `src/contracts/policy.ts` | 공통 `RunContext` 조립, 공유 모델 호출 예산 경계 적용, Jev 결정 집행, SQLite 원장 기록, 다음 관측으로 연결 | 오류별 조건문·정규식 분류, 고정 토큰 임계치 강제 전환, 검증 자동 커밋·재검증, 다중 지점 예산 검사 |

---

## 3. 최소 코드 경계 (물리·권한·예산 불변식)

정적 코드가 모델 판단 대신 강제하는 경계는 **모델 판단으로 대체할 수 없는 물리 격리·실행 정착·공유 예산·객관 검증 불변식**으로만 엄격히 한정한다.

1. **전용 Worktree 격리 및 안전 랜딩**
   - 작업당 전용 실행 Worktree를 사용하며 사용자 작업 트리(`main`)를 건드리지 않는다.
   - 타깃 브랜치가 다른 Worktree에 체크아웃돼 있거나 작업 트리가 더럽거나 분기된 경우 `update-ref` / 강제 반영을 거절하고 결과 커밋 SHA만 제공한다.
   - 최종 스쿼시 전후 `HEAD^{tree}` 해시가 마지막으로 검증 통과한 트리 해시와 완전히 일치해야 한다.
2. **실시간 실행과 `resume`에 통일된 실행 소유권·종료 정착(`settled`) 규칙**
   - 별도 OS 프로세스 추적 같은 과잉 인프라는 두지 않으며, 실시간 실행과 `resume`에 서로 다른 안전 규칙을 만들지 않는다.
   - 실시간 실행과 재개 모두 원장의 실행 상태(`in_flight_attempt_id`), 어댑터·검증 종료 확인(`turnSettled`, `processSettled`), 미기록 작업 트리 변경을 관측해 Jev에 전달한다.
   - **종료가 확인된 상태**: 미기록 변경이 있으면 시도 커밋으로 보존한 뒤 진행한다.
   - **종료가 불명확한 상태** (실시간 `turnSettled=false` 또는 `processSettled=false`, 비정상 중단으로 `in_flight_attempt_id !== null`, 또는 `halted_unsettled` 상태에서의 재개): 작업 트리에 대한 모든 쓰기·커밋·복원을 차단한다. 재개 요청 시에는 **읽기 전용(`sandbox: 'read-only'`) Jev 조사**부터 수행해 현재 상태와 권고 행동만 보고하며, 해당 단일 Worktree에서의 쓰기 재개는 운영자/사용자가 종료 확인(`--confirm-settled`)을 명시했을 때만 허용한다.
3. **모든 모델 호출이 공유하는 단일 예산 경계 (`ModelGateway`)**
   - 분기마다 예산을 중복 검사하지 않고, **코딩 워커 턴과 Jev 판단 호출(재시도 포함)이 모두 통과하는 단일 모델 호출 실행 경계**에서 예산을 확인한다.
   - 예산 상한은 코드가 집행하고, 문맥 사용량(`contextTokens`)과 독립 작업 경계(`independentBoundary`)는 Jev에 전달하는 관측 정보로 다루며, 세션 유지·전환은 Jev가 선택한다.
   - 이미 완료된 마지막 모델 호출 이후의 결정론적 Host 검증·스쿼시·완료 판정은 모델 호출이 아니므로 예산으로 차단하지 않는다.
4. **Host 검증 명령의 객관적 실행·소유 및 무손실 계약 스냅샷**
   - 작업 계약에서 기계 판독 대상은 `verification-contract.yaml`(표준 `js-yaml`) 하나로 한정한다. `SOT.md`와 `ExecPlan.md`는 정규식으로 재가공하지 않고 **원문 그대로** SQLite에 스냅샷해 `RunContext`에 전달하며, 저장소별 프로젝트 기준 문서는 `verification-contract.yaml`의 선택 필드 `projectSot`로 동적 경로 참조만 연결한다(하드코딩 파일명 금지).
   - `verification-contract.yaml`의 누락·잘못된 명령·명시적 `skipVerification: true` 없는 빈 검증은 fail-closed로 거부한다.
   - 1슬라이스 작업에서 `finalGate` 명령이 방금 통과한 슬라이스 명령과 완전히 동일하면 중복 재실행을 생략한다.
   - 슬라이스 및 최종 검증(`finalGate`) 명령 실행·트리 무변조 확인 권한은 Host에 있으며, 검증 중 작업 트리가 변조되면 자동 커밋하지 않고 `verification_mutated_worktree` 사실과 변경 경로를 Jev 판단 모듈에 넘긴다. Host 최종 검증이 통과하면 `completed` 확정 직전에 Jev가 읽기 전용 최종 수용 검토(`final_acceptance_review`)로 SOT 충족 여부를 확인한다.

---

## 4. 경량 데이터 계약 (행동 집행 최소 정보)

출력은 선택한 행동 집행에 필요한 최소 정보로 구성하며, 재시도와 세션 전환 정책은 교체 가능하게 둔다.

### 4.1 코딩 워커 출력 (`WorkerSignal`)
```ts
export type WorkerSignalStatus = 'continue' | 'ready' | 'question';

export interface WorkerSignal {
  status: WorkerSignalStatus;
  summary: string;
}
```
- `status: 'continue'`: 슬라이스 내 구현 계속 진행 (공유 모델 호출 예산 경계 확인 후 동일 세션 유지)
- `status: 'ready'`: Host 슬라이스 필수 검증 요청
- `status: 'question'`: 곧바로 사용자 대기 상태로 보내지 않고 **읽기 전용 Jev 판단 모듈이 먼저 검토**한다. 저장소 코드나 작업 계약 조사만으로 답할 수 있는 질문이면 Jev가 `continue_session` 또는 `new_session` 지시로 자체 해결하고, 실제 사용자 의사결정이 필요할 때만 `ask_user`로 전환한다.
- 응답이 스키마에 맞지 않거나 자연어만 나와도 작업 결과(시도 커밋)를 버리지 않고 `rawMessage` + Git 변경 사실을 Jev 판단 모듈에 전달한다.

### 4.2 Jev 판단 모듈 출력 (`JevDecision` — 행동별 태그드 유니온)
```ts
export interface ConditionalNote {
  approach: string;
  condition: string;
  revisitIf: string;
}

export type JevDecision =
  | {
      action: 'approve_completion';
      summary: string;
    }
  | {
      action: 'continue_session';
      directive: string;
      note?: ConditionalNote;
    }
  | {
      action: 'new_session';
      workspace: 'keep' | 'restore_checkpoint';
      directive: string;
      note?: ConditionalNote;
    }
  | {
      action: 'ask_user';
      question: string;
    }
  | {
      action: 'pause_blocked';
      reason: string;
    };
```
- 선택한 행동에 필요한 정보만 담으며, `ask_user + restore_checkpoint`나 `continue_session + restore_checkpoint` 같은 불필요·모순 조합을 타입 수준에서 배제한다 (`restore_checkpoint`는 새 세션을 여는 `new_session`에서만 선택 가능). `approve_completion`은 `final_acceptance_review` 단계에서만 허용된다(타 단계 반환 시 fail-closed 거부).
- 로컬 빌드·설정·포트·포맷 등 Worktree 내부에서 해결 가능한 환경 문제는 별도 호스트 셸 훅을 두지 않고 Jev가 `continue_session` 또는 `new_session`의 `directive`로 워커 샌드박스 안에서 해결하게 한다.
- Jev 호출이 일시 실패하면 근거 없는 복원 판단을 생성하지 않고 작업 트리를 유지한 채 교체 가능한 `RetryPolicy` 범위(공유 예산 경계 내)에서 재시도하며, 정책 한도 후에도 불능이면 변경 보존 상태로 일시정지(`paused_judge_unavailable`, `resume` 시 재판단부터 재개)한다.

### 4.3 단일 공통 문맥 (`RunContext`)
초기 실행, 슬라이스 전환, 접근 전환(피벗), Jev 판단이 각각 프롬프트를 따로 조립해 계약이 누락되는 문제를 구조적으로 차단하기 위해, 모든 모델 입력은 단일 `RunContext` 뷰를 공유한다.
- **작업 계약(무손실 원문)**: `SOT.md` 원문, `ExecPlan.md` 원문, `contractDir`, 동적 `projectSot` 경로 참조(작업 트리에서 최신본 직접 열람), 전체 슬라이스 진행 상태(`done`/`active`/`pending`)
- **Git 기준점**: `startBaselineSha`, `verifiedCheckpointSha`, 직전 `attemptCommitSha`
- **최신 관측 사실**: 최근 실행 오류(`turn.error`), 변경 경로, 검증 명령·종료코드·출력·변조 여부, 문맥 사용량(`contextTokens`), 독립 작업 경계(`independentBoundary`)
- **조건부 실패 메모**: `ConditionalNote` (`approach`, `condition`, `revisitIf` — 영구 금지 대신 조건부 기록)
- **현재 지시**: 현재 슬라이스 목표 또는 Jev의 `directive`

---

## 5. 제어 루프 요약

```text
작업 시작 / 재개
  → 통일된 정착 확인 (원장 in_flight_attempt_id · settled 상태 · 미기록 변경 관측)
      ├─ 종료 불명확 & --confirm-settled 미지정
      │     → 쓰기·커밋·복원 차단 → 공유 ModelGateway 경계로 읽기 전용 Jev 조사·보고 → halted_unsettled 대기
      └─ 종료 확인됨 (또는 --confirm-settled 확인)
            → 미기록 변경이 있으면 시도 커밋으로 보존 → 실행 진입

공유 모델 호출 예산 경계 (ModelGateway — 워커 턴과 Jev 호출·재시도 모두 공유)
  → 코딩 워커 실행
  → 실시간 정착 확인 (turnSettled=false → 쓰기·복원 없이 즉시 halted_unsettled)
  → 시도 커밋 보존 (attemptCommitSha, 새 파일 포함)
  → 결과 분기:
      - continue → 다음 워커 턴 (ModelGateway 통과)
      - question → Jev 판단 모듈 (저장소·계약으로 해결 가능 시 continue/new_session, 아니면 ask_user)
      - ready → Host 필수 검증 실행 (processSettled + 전후 트리 무변경 확인)
          ├─ processSettled=false → halted_unsettled
          ├─ 통과 & 트리 무변경 → verifiedCheckpointSha 갱신
          │     ├─ 남은 슬라이스 있음 → 교체 가능 SessionTransitionPolicy → Jev가 contextTokens·independentBoundary 관측 후 세션 유지/전환 선택
          │     └─ 남은 슬라이스 없음 → finalGate (1슬라이스 동일 명령 중복 생략) → Jev 최종 수용 검토(`final_acceptance_review`)
          │           ├─ approve_completion → HEAD^{tree} 일치 스쿼시 & 안전 랜딩
          │           └─ 보완·질문·차단 → 루프 복귀 또는 일시정지
          └─ 실패·타임아웃·변조 → Jev 판단 모듈
      - 워커 오류·형식 불일치·모호 응답 → Jev 판단 모듈
  → Jev 판단 모듈 (ModelGateway 통과, 읽기 전용 조사, 교체 가능 RetryPolicy)
      → [continue_session | new_session(keep/restore_checkpoint) | ask_user | pause_blocked] 집행 → 루프 복귀
```

---

## 6. 리뷰 및 변경 게이트 (Anti-Bloat Gate)

코드 변경이나 리뷰를 수행할 때 모든 제안은 아래 2단계 질문으로 먼저 거른다.
1. **이 문제는 팩트 수집·무결성 오류(거짓 통과·경로 잘림·상태 유실·타 워크트리 훼손)인가?** → 그렇다면 기반 수집·저장 버그를 직접 고친다.
2. **이 문제는 실패·전환·질문 후 대응 전략인가?** → 그렇다면 오케스트레이터에 오류별 `if-else`, 고정 전환 공식, 정적 복원 fallback을 추가하지 않고, **Jev 판단 모듈이 정확한 사실을 받아 스스로 판단·행동·재관측할 수 있는지**만 점검한다.
