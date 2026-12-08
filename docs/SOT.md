# Moonshot Relay v2 Source of Truth (SOT)

> **최상위 헌법 기준 (Constitutional Criterion)**
> 모든 설계·구현·리뷰의 기준은 **"실패를 막는 방어 규칙이 충분한가"** 가 아니라,
> **"모델(코딩 워커와 Jev 판단 모듈)이 정확한 사실을 받고, 판단하고, 행동하고, 다시 관측할 수 있는가"** 이다.

> 현행화 기준: 2026-12-08, v2 전환부터 `preparation`·원장 분리·선택적 어드바이저 설계 결정까지 반영. 이 문서는 요구사항이며 구현·실환경 검증 완료를 선언하지 않는다.
> 기본 흐름: **작업 전 준비(`preparation`) → 계약 활성화(`begin_execution`) → 구현 반복 → 구현 완료 후보(`ready`) → 검증·Jev 최종 수용 → 정상 종료(`completed`)**. 보완이 필요하면 Jev 결정으로 구현을 이어간다.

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
| **1. 팩트 수집** | `src/core/fact-collector.ts`, `src/workspace/run-worktree.ts`, `src/adapters/` | 실행 결과(`WorkerTurnOutcome`), 실행 오류(Codex의 `turn.error` 등), 문맥 사용량(`contextTokens`), 독립 작업 경계(`independentBoundary`), 무손실 변경 경로(`git status --porcelain=v1 -z -uall`), 검증 종료코드·출력·타임아웃·프로세스 정착(`processSettled`)·검증 전후 트리 변조 여부를 왜곡 없이 수집·전달 | 실패를 숨기거나 계약상 허용되지 않은 빈 검증을 통과 처리하는 행위, 검증 단계에서 코드를 자동 수정·자동 커밋하는 행위 |
| **2. 코딩 워커** | `src/contracts/worker-contract.ts`, `src/adapters/` | 전용 Worktree 안에서 코드를 읽고 구현·수정·디버깅한 뒤 행동 신호(`WorkerSignal`)를 반환 | 매 턴 회고록(접근·결정·가정 배열) 강제 제출, 응답 형식 불일치를 이유로 유효한 작업 결과(시도 커밋)를 폐기하는 행위 |
| **3. Jev 판단 모듈** | `src/core/jev-judge.ts` | 슬라이스 내 연속 진행(`continue`)과 객관 검증 통과 외의 **작업 전 준비(`preparation`: 요청 해석·모호성 판단·추가 조사 지시·계약 활성화)·모든 실패·모호·워커 질문 검토(`question`)·사용자 답변 재판단·슬라이스 전환·재개 판단·최종 완료 수용 검토(`final_acceptance_review`)** 를 전담. 작업 트리를 읽기 전용(Codex는 `sandbox: 'read-only'`)으로 조사해 행동별 최소 유니온(`JevDecision`)을 반환 | 근거 없는 정적 복원 판단 생성, 불가능한 행동·복원 조합 표현, `final_acceptance_review` 외 단계에서의 `approve_completion` 반환 |
| **4. 얇은 결정론적 오케스트레이터** | `src/core/loop-runner.ts`, `src/core/model-gateway.ts`, `src/core/run-context.ts`, `src/storage/run-store.ts`, `src/contracts/policy.ts` | 공통 `RunContext` 조립, 공유 모델 호출 예산 경계 적용, Jev 결정 집행, SQLite 원장 기록, 다음 관측으로 연결 | 오류별 조건문·정규식 분류, 고정 토큰 임계치 강제 전환, 검증 자동 커밋·재검증, 다중 지점 예산 검사 |

- 실행 제공자는 `codex`, `claude`, `agy`, `qwen`, 폐쇄망 `ade`를 지원하며 Qwen/Ade는 공용 어댑터를 사용한다. `--agent` 선택은 원장에 보존하고 재개 시 계승한다. 어댑터 공통 실행·정착 처리는 `adapter-runtime.ts`가 담당한다.
- 읽기 전용 조사는 제공자별 실행 옵션으로 연결하되, 옵션 존재와 실제 쓰기 차단 검증은 구분한다. 제공자가 달라도 Jev의 읽기 전용 책임은 동일하다.
- 워커의 무응답 제한은 총 작업 시간 대신 활동 기반 idle timeout을 사용한다. 정상 활동 중인 턴을 총 경과 시간만으로 중단하지 않는다.
- **역할별 모델 분리와 선택적 어드바이저**: Jev는 판단 역할이며 모든 Jev 호출을 고비용 모델에 고정하지 않는다. 일반 판단은 기본 Jev 모델이 수행하고, 어려운 설계·상충 근거 판단만 선택적 상위 모델(`consult_advisor`)로 이관한다. 정보 부족은 조사(`investigate`), 사용자 선택은 질문(`ask_user`), 추론 한계만 어드바이저로 다루며, 단계명·실패 횟수·난이도 점수 기반의 정적 자동 승격 규칙은 두지 않는다.

---

## 3. 최소 코드 경계 (물리·권한·예산 불변식)

정적 코드가 모델 판단 대신 강제하는 경계는 **모델 판단으로 대체할 수 없는 물리 격리·실행 정착·공유 예산·객관 검증 불변식**으로만 엄격히 한정한다.

1. **전용 Worktree 격리 및 안전 랜딩**
   - 작업당 전용 실행 Worktree를 사용하며 사용자 작업 트리(`main`)를 건드리지 않는다.
   - 기존 Relay Worktree 안에 새 실행 Worktree를 중첩 생성하지 않는다. 미랜딩 결과를 이어받을 때는 원본 저장소와 `--base-ref`를 사용한다.
   - 타깃 브랜치가 다른 Worktree에 체크아웃돼 있거나 작업 트리가 더럽거나 분기된 경우 `update-ref` / 강제 반영을 거절하고 결과 커밋 SHA만 제공한다.
   - 완료 결과는 기본적으로 스쿼시 커밋 SHA로 제공한다. 타깃 반영은 `--land` 요청 시 수행하며, 미반영 완료 결과는 `resume --land`로 다시 요청할 수 있다.
   - 최종 스쿼시·랜딩 대상 트리는 계약에 따른 검증 통과 또는 명시적 검증 생략으로 슬라이스 완료 시 기록한 체크포인트의 트리와 일치해야 한다. 명령 생략은 검증 실행·통과 증거로 취급하지 않는다. 스쿼시 전후 `HEAD^{tree}` 보존 검사도 함께 유지한다. 일치가 증명되지 않으면 랜딩하지 않고 관측 사실만 기록한 채 기존 중단 상태로 멈춘다.
2. **실시간 실행과 `resume`에 통일된 실행 소유권·종료 정착(`settled`) 규칙**
   - 별도 OS 프로세스 추적 같은 과잉 인프라는 두지 않으며, 실시간 실행과 `resume`에 서로 다른 안전 규칙을 만들지 않는다.
   - 실시간 실행과 재개 모두 원장의 실행 상태(`in_flight_attempt_id`), 어댑터·검증 종료 확인(`turnSettled`, `processSettled`), 미기록 작업 트리 변경을 관측해 Jev에 전달한다.
   - **종료가 확인된 현행 구현 상태**: 미기록 변경이 있으면 시도 커밋으로 보존한 뒤 진행한다. 향후 계약·활성 슬라이스가 없는 준비 상태에서는 가짜 시도나 보존 커밋을 만들지 않고 변경 경로와 정착 사실을 Jev에 전달한다. 구현 진입 시 실제 슬라이스와 검증 기준 트리에 연결할 수 있을 때만 기존 보존 경계로 인계하며, 연결할 수 없으면 워커 실행을 차단한다.
   - **종료가 불명확한 상태** (실시간 `turnSettled=false` 또는 `processSettled=false`, 비정상 중단으로 `in_flight_attempt_id !== null`, 또는 `halted_unsettled` 상태에서의 재개): 작업 트리에 대한 모든 쓰기·커밋·복원을 차단한다. 재개 요청 시에는 **읽기 전용(`sandbox: 'read-only'`) Jev 조사**부터 수행해 현재 상태와 권고 행동만 보고하며, 해당 단일 Worktree에서의 쓰기 재개는 운영자/사용자가 종료 확인(`--confirm-settled`)을 명시했을 때만 허용한다.
3. **모든 모델 호출이 공유하는 단일 예산 경계 (`ModelGateway`)**
   - 분기마다 예산을 중복 검사하지 않고, **코딩 워커 턴과 Jev 판단 호출·준비 조사·선택적 어드바이저 이관(재시도 포함)이 모두 통과하는 단일 모델 호출 실행 경계**에서 예산을 확인하며, 호출별 역할과 실제 사용량을 원장에 관측한다.
   - 기본 상한은 `run` 또는 `resume` 한 번의 **연속 루프당 모델 호출 40회**이다. 명시적 재개는 새 예산 창을 시작하며, SQLite의 누적 호출 수는 초기화하지 않는다. 별도 슬라이스별 차단 한도는 두지 않는다.
   - 예산 상한은 코드가 집행하고, 문맥 사용량(`contextTokens`)과 독립 작업 경계(`independentBoundary`)는 Jev에 전달하는 관측 정보로 다루며, 세션 유지·전환은 Jev가 선택한다.
   - Host 검증과 Jev 승인 이후의 스쿼시·랜딩·완료 기록은 결정론적 처리이므로 모델 호출 예산으로 차단하지 않는다. **Jev 최종 수용 판단은 모델 호출**이므로 같은 예산을 소비하며, 예산 소진 시 검증이 끝났더라도 `completed`로 확정하지 않는다.
4. **Host 검증 명령의 객관적 실행·소유 및 무손실 계약 스냅샷**
   - 기계 판독 계약은 `verification-contract.yaml`(표준 `js-yaml`)로 모은다. 기존 `verification-contract.json` 입력 호환 경로는 유지하며, 두 파일을 병합하지 않고 YAML을 우선한다. 슬라이스 ID·순서는 이 계약에서 읽는다. `SOT.md`와 `ExecPlan.md`는 섹션별 정규식 추출로 계약을 재구성하지 않고 **원문 전체**를 SQLite에 스냅샷해 `RunContext`에 전달한다. 저장소별 프로젝트 기준 문서는 선택 필드 `projectSot`로 동적 경로 참조만 연결한다(하드코딩 파일명 금지).
   - 기존 프로그램 입력(`normalizeTaskContract`)과 SQLite의 이전 계약 스냅샷 호환성을 유지한다. 구조화된 `acceptanceCriteria`·`constraints`·`nonGoals`는 원문 계약이 없는 기존 입력을 위해 유지한다.
   - 검증 계약 누락·잘못된 명령·명시적 `skipVerification: true` 없는 빈 **슬라이스 검증**은 fail-closed로 거부한다. 조사·문서화·실기기 확인처럼 적합한 셸 검증이 없으면 명시적으로 생략하며, 형식적 통과를 위한 검증 명령을 만들지 않는다.
   - `finalGate`는 추가 통합 검증이 필요한 경우 선언하는 **선택 항목**이다. 항목 누락은 추가 최종 명령을 실행하지 않는다는 뜻이며, 전체 검증이나 Jev 수용을 생략한다는 뜻이 아니다. 선언한 최종 게이트의 빈 명령은 명시적 `skipVerification: true` 없이는 거부한다(프로그램 입력은 `finalGateSkipVerification`).
   - 1슬라이스 작업에서 `finalGate` 명령이 방금 통과한 슬라이스 명령과 완전히 동일하면 중복 재실행을 생략한다.
   - 슬라이스 및 최종 검증(`finalGate`) 명령 실행·트리 무변조 확인 권한은 Host에 있으며, 검증 중 작업 트리가 변조되면 자동 커밋하지 않고 `verification_mutated_worktree` 사실과 변경 경로를 Jev 판단 모듈에 넘긴다. 계약에 따른 검증 실행·생략 처리가 끝나면 `completed` 확정 직전에 Jev가 읽기 전용 최종 수용 검토(`final_acceptance_review`)로 SOT 충족 여부를 확인한다. 명령 통과나 생략만으로 최종 완료를 확정하지 않는다.
5. **무손실 원장·관심사 분리 및 재개 입력 복원 불변식**
   - 질문 원문·답변 이력(`clarification_questions`)과 다음 실행 지시(`pendingPrompt`)를 분리하고, 판단·읽기 전용 조사 원장(`decision_calls`)과 구현·변경 보존 시도(`attempts`)를 분리해 워커 시도 번호와 신호 의미를 오염시키지 않는다.
   - 계약 부재(`null`, 준비 단계)와 계약 파싱 오류를 구분하며, 렌더러·복구 경로에서 빈 `TaskContract`나 가짜 슬라이스를 합성하지 않는다.
   - 스키마 마이그레이션 시 기존 판단·출처(`sourceAttemptId`)·질문/답변을 이관 없이 삭제하지 않으며, 중단 후 재개 무결성은 DB 저장 확인이 아니라 **실제 모델 입력에 대기 판단의 원래 관측·Q/A가 누락 없이 복원되는지**로 검증한다.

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
      action: 'investigate';
      directive: string;
    }
  | {
      action: 'begin_execution';
      contract: TaskContractInput;
    }
  | {
      action: 'consult_advisor';
      question: string;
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
- 선택한 행동에 필요한 정보만 담으며, `ask_user + restore_checkpoint`나 `continue_session + restore_checkpoint` 같은 불필요·모순 조합을 타입 수준에서 배제한다 (`restore_checkpoint`는 새 세션을 여는 `new_session`에서만 선택 가능).
- **행동 의미 분리 및 단일 허용 집합**: 읽기 전용 조사(`investigate`, 최소 `{ report }` 출력)와 코딩 세션 유지(`continue_session`)를 같은 이름으로 과부하시키지 않는다. 허용 행동 집합은 현재 실행 사실(phase·정착 상태·어드바이저 설정)에서 단일 권위로 계산하며, 출력 스키마·파서·집행기가 동일 집합을 공유한다(`approve_completion`은 `final_acceptance_review`에서만, `begin_execution`은 `preparation`에서만, `consult_advisor`는 어드바이저가 설정된 기본 Jev 호출에서만 허용).
- 로컬 빌드·설정·포트·포맷 등 Worktree 내부에서 해결 가능한 환경 문제는 별도 호스트 셸 훅을 두지 않고 Jev가 `continue_session` 또는 `new_session`의 `directive`로 워커 샌드박스 안에서 해결하게 한다.
- Jev 호출 실패 시 기본 `RetryPolicy`는 **즉시 재시도 0회**이며, 작업 트리를 보존하고 `paused_judge_unavailable`로 일시정지한다. `resume`은 재판단부터 시작한다. 교체 가능한 인터페이스는 유지하며, 별도로 주입한 정책이 재시도를 허용할 때도 동일한 공유 예산 경계를 통과한다. 실패를 이유로 정적 복원 결정을 생성하지 않는다.
- 기본 `SessionTransitionPolicy`는 슬라이스 전환을 항상 Jev에 맡긴다(`ask_jev`). 정책 인터페이스가 존재한다는 이유로 기본 실행에 별도 전환 공식이나 임계치를 추가하지 않는다.
- 세션 교체·완료 시 지원 어댑터의 워커 스레드를 best-effort로 아카이브한다. 아카이브 실패는 전환·완료를 막지 않는다.

### 4.3 단일 공통 문맥 (`RunContext`)
초기 준비, 구현 실행, 슬라이스 전환, 접근 전환(피벗), Jev 판단이 각각 프롬프트를 따로 조립해 계약이나 원 요청이 누락되는 문제를 구조적으로 차단하기 위해, 모든 모델 입력은 명시적 `executionPhase` 판별자를 가진 단일 `RunContext` 뷰를 공유한다.
- **준비 문맥 (`preparation`)**: `runId`, 원 요청·출처, 선택적 계약 초안, 조사 결과·오류, 질문/답변 이력 (가짜 `TaskContract`나 `final_gate` 오표시 금지)
- **작업 계약(구현·최종 검토, 무손실 원문)**: `SOT.md` 원문, `ExecPlan.md` 원문, `contractDir`, 동적 `projectSot` 경로 참조(작업 트리에서 최신본 직접 열람), 전체 슬라이스 진행 상태(`done`/`active`/`pending`)
- **Git 기준점**: `startBaselineSha`, `verifiedCheckpointSha`, 직전 `attemptCommitSha`
- **최신 관측 사실**: 최근 실행 오류(`turn.error`), 변경 경로, 검증 명령·종료코드·출력·변조 여부, 문맥 사용량(`contextTokens`), 독립 작업 경계(`independentBoundary`)
- **조건부 실패 메모**: `ConditionalNote` (`approach`, `condition`, `revisitIf` — 영구 금지 대신 조건부 기록)
- **현재 지시**: 현재 슬라이스 목표 또는 Jev의 `directive`

---

## 5. 제어 루프 요약

작업 전 준비(`preparation`)도 `Fact Collection → Jev Judgment → Thin Orchestrator` 루프에 편입한다. 채팅 스킬(`/moonshot-relay`, `/mr`)은 사용자 요청·지정 자료·기존 결정 전달과 CLI 실행·질문/상태 중계만 맡으며, 계약을 임의 확정하거나 별도 실행 루프·원장 직접 조작을 수행하지 않는다.
- **모호성 판단 경계**: 저장소·기존 합의·유효 명세로 확인 가능한 사실은 조사(`investigate`)로 해결하고, 해석에 따라 구현 결과·사용자 가시동작·수용 기준이 달라지는데 선택 근거가 없는 미결 결정만 `ask_user`로 묻는다. 이미 결정·위임된 사항은 불필요하게 재확인하지 않는다.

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
      - ready → Host 슬라이스 검증 (명시적 skip은 명령 생략; 실행 시 processSettled + 전후 트리 무변경 확인)
          ├─ processSettled=false → halted_unsettled
          ├─ 통과 & 트리 무변경 / 계약상 명시적 생략 → 슬라이스 완료·체크포인트 기록
          │     ├─ 남은 슬라이스 있음 → 교체 가능 SessionTransitionPolicy → Jev가 contextTokens·independentBoundary 관측 후 세션 유지/전환 선택
          │     └─ 남은 슬라이스 없음 → 선택적 finalGate (누락·명시적 skip·1슬라이스 동일 명령은 실행 생략) → Jev 최종 수용 검토(`final_acceptance_review`, ModelGateway 통과)
          │           ├─ approve_completion → HEAD^{tree} 일치 스쿼시 → 요청 시 안전 랜딩 → completed
          │           └─ 보완·질문·차단 → 루프 복귀 또는 일시정지
          └─ 실패·타임아웃·변조 → Jev 판단 모듈
      - 워커 오류·형식 불일치·모호 응답 → Jev 판단 모듈
  → Jev 판단 모듈 (ModelGateway 통과, 읽기 전용 조사, 교체 가능 RetryPolicy)
      → [continue_session | new_session(keep/restore_checkpoint) | ask_user | pause_blocked] 집행 → 루프 복귀
```

명령 생략은 검증 명령이 실행되어 통과했다는 증거가 아니다. 최종 수용 중 예산 소진·Jev 불능으로 멈춘 경우에는 기존 검증 결과를 보존해 수용 검토를 재개한다. **모든 단계(`preparation`·`slice_execution`·`final_gate`)의 사용자 답변은 Jev 재판단으로 수렴**하며, 답변 수신만으로 해소나 워커 복귀를 단정하지 않고 Jev 결정에 따라 다음 행동을 집행한다.

---

## 6. 리뷰 및 변경 게이트 (Anti-Bloat Gate)

코드 변경이나 리뷰를 수행할 때 모든 제안은 아래 3단계 질문으로 먼저 거른다.
1. **이 문제는 팩트 수집·무결성 오류(거짓 통과·경로 잘림·상태 유실·마이그레이션 손실·타 워크트리 훼손)인가?** → 그렇다면 기반 수집·저장 버그를 직접 고친다.
2. **이 문제는 실패·전환·질문 후 대응 전략인가?** → 그렇다면 오케스트레이터에 오류별 `if-else`, 고정 전환 공식, 정적 복원 fallback을 추가하지 않고, **Jev 판단 모듈이 정확한 사실을 받아 스스로 판단·행동·재관측할 수 있는지**만 점검한다.
3. **이 변경이 ① 프롬프트 지침만으로 행동을 기대하는가, ② 기계적 판정기·절차를 덧대는가, 아니면 ③ 모델이 정확한 사실을 관측하고 스스로 행동·수정할 수 있는 실행 연결을 만드는가?** → ③의 실행 연결만 채택하며, 모의(mock) 라우팅 테스트 통과와 실모델 판단 품질(모호성 해소·계약 구성)을 하나의 PASS로 합치지 않는다.
