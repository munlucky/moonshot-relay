# 계획서 한 번으로 구현·수정·검증을 끝내는 실행 계획

2026-12-04 확정 (v2.2) · 현행 구현 `b4535d1f` · 기존 기능 연결·통합 계획 · [기존 사용 기록과 조사 근거](STRATEGY.md) · [기존 기능 매핑 검수표](LOOP-FUNCTION-REVIEW.md)

사용자는 `moon-relay-kernel next --plan <계획서 파일> --project-root <저장소>`(또는 `--prompt` / `--doc`)를 한 번 실행한다. **모델은 제품을 개발하고, 포그라운드 CLI Host는 단일 Fresh-Session 루프로 작업을 끝까지 이어가며, Kernel은 요구한 동작이 입증됐는지 판정한다.** 사용자가 받는 결과는 요구사항별로 기대한 동작, 관찰한 결과, 전체 완료 여부다.

## 1. 단일 루프 실행 계약 (`next.action.type` 기준)

새 행동 계약을 신설하지 않고, 기존 Kernel의 `report.next.action.type`([run-loop.ts](../../../../src/kernel/run/run-loop.ts#L412-L485))과 작업 선택 결과 `getExecutableSteps(runId).mode`([work-cursor.ts](../../../../src/kernel/run/work-cursor.ts#L611-L625))를 단일 Host 루프가 그대로 소비한다.

| Kernel `action.type` | Host가 실행하는 기존 기능 | 다음 단계로 넘기는 결과 |
|---|---|---|
| `implement` (`mode: 'sequential'`) | `beginAttempt(stepId)` → `model-capsule-view` + 최신 핸드오프 조립 → 새 세션(`thread/start`, 소유자 트리 + `verifyWriterGroupExited`) → Git 변경·`usageReceipt`·증거 매핑 수집 | 현재 Step·Attempt에 귀속된 `controlPlane.report()` 제출 |
| `implement` (`mode: 'parallel'`) | 기존 `parallel-dispatcher`로 Worktree 병렬 실행·통합 Worktree 수렴 (충돌·통합 시험 실패 시 같은 단일 루프의 `fix` 새 세션으로 귀속) | 통합 리비전의 `controlPlane.report()` 제출 |
| `fix` | `beginAttempt(stepId)` → 실패 의무·기대값/관찰값·실패 가설을 담은 최신 핸드오프로 새 세션(`thread/start`) 실행 | 수정 리비전의 `controlPlane.report()` 제출 |
| `review` | 기존 `lifecycle-bridge`의 독립 리뷰 호출 및 정산 | 반환된 `report.next.action` 계속 소비 |
| `report` / `finalize` | **모델 턴을 열지 않고** Host가 기존 `controlPlane.report()` 정산·finalization 재시도를 직접 수행 (`UNRECOVERABLE_FINALIZATION_STATUSES`면 안내 후 종료) | 모델 운영 호출 0회로 정산 마무리 |
| `blocked` | 질문·사유(`action.reason`, `action.guidance`)를 사용자에게 반환 (대화형이면 입력 수신, 비대화형이면 Run ID와 함께 대기 종료) | 응답·승인·`waiver` 반영 후 같은 Run·Step 재개 |
| `done` | 기존 `finalization` 결과와 Trust Authority 요구별 체크리스트 반환 | 최종 납품 완료 |

- **턴 종료 ≠ 작업 완료**: 모델 출력의 `status`(`turn_done` / `blocked` / `needs_input`)는 해당 턴의 종료 신호일 뿐이며, 전체 작업 완료는 오직 Kernel `report.next.action.type === 'done'`으로만 판정한다.
- **기존 기능 보존**: 기존 지식 추출기·타입, 승인·`waiver`, 직접 CLI·MCP JSON 호출 호환성은 모두 유지한다.

## 2. 기존 구현을 연결·통합하는 순서 (Step 1–5)

### ① 요청 접수와 기존 Step Ledger 연결 (`plan-intake` → `ensureRun` → `planRunSteps`)

현행 `next --plan`과 `parsePlanToTaskContract`, `bootstrapPlanRun`에 다음을 보완·연결한다.
- **원문 요구 100% 보존**: 본문과 목록이 섞여도 본문 요구를 누락하지 않고 `NormalizedAcceptance.statement`에 모두 반영한다(별도 `expectedBehavior` 필드 미신설).
- **통합 입력 및 선택적 질의**: `--plan` 외에 `--prompt` / `--doc`을 지원한다. 사용자 결정이 필요한 고위험 모호성(범위·비가역 결정 등)은 대화형/비대화형과 무관하게 `blocked`로 대기하고 응답 후 동일 Run을 재개한다(`--assume-defaults` 명시 시에만 `[Assumption]` 기록 후 진행).
- **실제 Step 등록**: 명시된 단계를 Host 메모리(`completedSteps`)가 아닌 기존 `planRunSteps`에 전달한다. 단계 구분이 없으면 단일 작업으로 시작한다. [CLI 진입점](../../../../src/application/kernel-cli/main.ts) · [Kernel 접수](../../../../src/kernel/control-plane.ts) · [Step 계획](../../../../src/kernel/run/step-planner.ts)

### ② 단일 Fresh-Session 루프와 공통 결과·사용량 전달 통합

- `plan-runner`, `plan-parallel-runner`, `host-worker-sessions`, `loop-handoff`의 중복 진행 루프를 단일 `runHostSessionLoop`로 수렴한다.
- 단일/순차 작업은 기존 소유자 작업트리 직접 실행 + `verifyWriterGroupExited`를 유지하고, 병렬 트랙에만 기존 `parallel-dispatcher`의 Worktree 격리·통합(`materializeOwnerDelivery`)을 사용한다.
- `CODEX_PLAN_WORKER_OUTPUT_SCHEMA`의 3필드 출력(`status`, `summary`, `blocker`)을 기준으로 모델의 `changedPaths`·보고서 JSON 재제출을 제거하고, Host가 보관한 `stepId`·`attemptId`·`capsuleId`와 실제 Git 변경을 결합해 `controlPlane.report()`에 전달한다.
- 모든 새 세션 턴 종료 시 기존 `buildUsageReceipt` → `controlPlane.recordModelUsage`를 호출하고, `model-capsule-view`의 프로젝트 문맥·지식 투영을 새 세션 입력에 연결한다. [모델 출력 어댑터](../../../../src/host/kernel/adapters/codex.ts) · [문맥 투영](../../../../src/host/kernel/model-capsule-view.ts) · [사용량 기록](../../../../src/host/kernel/usage-receipt.ts) · [작업 귀속](../../../../src/kernel/run/work-cursor.ts)

### ③ 요구 원문 ↔ 행동 단언 테스트 ↔ `EvidencePlan` ↔ Kernel 판정 연결

`NativeExecutionObservation`([adapter-dispatch.ts](../../../../src/host/kernel/adapter-dispatch.ts#L20-L26))은 진단용 식별자만 담으므로, **명령 실행 사실**과 **그 명령이 어느 요구(`acceptanceId`)를 입증하는지의 연결**을 명확히 구분한다.

1. **기존 시험 우선 재사용**: 접수·명령 탐색 시 기존 프로젝트 시험이 커버하는 요구(예: 기존 명령 호환, 리팩토링 회귀)는 해당 `commandRef`를 `evidencePlan`에 바로 연결한다. 소스 변경만으로 무조건 신규 행동 시험을 강제하지 않는다.
2. **요구–테스트 관계 설명과 Host 매핑**: 기존 시험이 부족한 행동 요구(예: 재시작 후 설정 유지)는 모델이 제품 작업의 일부로 해당 동작을 단언하는 테스트를 작성하고, 요구와 그 테스트의 관계를 설명한다. Host는 그 관계와 **실제 테스트 내용**을 바탕으로 실행 가능한 `commandRef`를 연결해 기존 `report.evidencePlans`([task-contract.ts](../../../../src/kernel/task/task-contract.ts#L324-L369))로 전달한다. Git 변경과 명령 카탈로그는 파일·실행 명령 확인에만 사용하며, 그 자체를 요구 충족의 근거로 삼지 않는다.
3. **Kernel 실행·판정 및 예외 완료**: 최종 실행과 기대값/관찰값 기록은 Kernel(`executeTrustedProof` + `TrustAuthority`)이 수행한다. 폐쇄망·외부 환경 부재 등으로 실행 불가능한 요구는 신규 상태·권한을 만들지 않고 기존 [trust-authority.ts](../../../../src/kernel/proof/trust-authority.ts#L478)의 `waiver` + `approvalReceipt` + `degraded` 경로에 매핑한다.
4. **사용자 라이브 체크리스트 표시**: `plan-runner`의 독자 판정(`buildRequirementOutcomes`)을 제거하고, Trust Authority의 요구별 판정(요구 원문 · `verified`/`failed`/`unverified`/`waived` · 실행 명령 및 관찰 결과 · 리비전)을 매 루프와 최종 결과에 표시한다.

### ④ 실제 한 건 완주 검증 후 대체된 중복 조정 코드 삭제

- §4의 CLI 저장·재시작·호환성 과제와 결함 주입→자동 `fix`→완료 대조 실행을 실제 모델로 완주한 뒤, 단일 루프로 완전히 대체되어 호출자가 사라진 중복 코드(`plan-runner` 순차 pre-loop·`activeThreadId` 재개·`buildRequirementOutcomes`, `plan-parallel-runner` 독자 통합 루프, `host-worker-sessions`의 `continueJob` 중복 루프)만 안전하게 삭제하고 [Kernel 스킬](../../../../skills/moon-relay-kernel/SKILL.md) 안내를 갱신한다.

## 3. 실제 운영 호출 24건의 책임 이관

온톨로지 Run `2fe443c2`에서 확인한 외부 모델 도구 호출 104회 중 24회에 운영 작업이 포함됐다. 아래 행 번호는 원본 세션 `01a23162-300d`의 기록이다. 한 호출에 섞여 있던 제품 수정·환경 준비·테스트는 모델의 개발 작업으로 센다.

| 원본 행 | 모델이 하던 운영 작업 | 새 흐름에서 담당하는 곳 |
|---|---|---|
| 234, 239, 244 | Kernel 소스에서 계약·Step·인수 조건 형식 조사 | ① Host의 계획서 접수 |
| 251 | 최초 계약 파일 작성·제출 | ① Host가 원문을 기존 Run에 연결 |
| 573, 671, 907 | 구현 파일을 발견할 때마다 경로를 고쳐 계약 재제출 | ① 저장소 단위 접수, ② Host가 실제 변경 경로 수집 |
| 719 | 사용자가 지정한 폐쇄망 검증 조건을 계약 전체로 재작성 | ① Host가 지시 변경을 전달하고 Kernel이 해당 조건 갱신 |
| 850, 921 | 검증 명령·대상 경로·요구 연결을 바꿔 계약 재제출 | ② Host의 변경 관찰, ③ Kernel의 요구별 증거 연결 |
| 312, 331, 416, 449, 503, 536 | 보고 헬퍼 작성 및 단계별 파일·시험 결과 전사 | ② Host의 턴 종료 처리 |
| 636, 878, 893, 928 | 보고용 검증 명령과 인수 조건 목록을 조립·재제출 | ③ Kernel이 해당 요구의 실행 증거를 정산 |
| 768, 773 | 설치 소스에서 검증 명령의 이름과 등록 규칙 조사 | ③ 기존 프로젝트 명령 탐색과 검증 연결 |
| 883, 888 | Kernel이 관찰한 변경 경로를 다시 읽고 보고서에 복사 | ② Host가 관찰한 경로를 바로 인계 |

## 4. 첫 인수 작업 — 설정을 저장하는 CLI

> 설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다. 기존 명령과 호환되어야 한다.

기존 명령과 회귀 시험이 있는 작은 CLI 저장소의 고정 커밋에서 시작한다. 위 문장을 계획서로 한 번 전달하고 실제 설치 CLI에서 다음 결과를 관찰한다.

| 계획서 요구 | 실행으로 확인할 결과 |
|---|---|
| 설정 저장과 재시작 후 유지 | 프로세스 A에서 기본값과 다른 값을 저장하고 종료한다. 같은 설정 디렉터리에서 새 프로세스 B로 조회했을 때 저장한 값이 출력된다. |
| 기존 명령 호환 | 변경 전부터 지원한 명령의 출력·종료 코드와 기존 회귀 시험이 통과한다. |
| 개발 연속성 | 같은 계획서의 대조 실행에서 값을 메모리에만 저장하는 구현을 사용한다. B의 실제 출력이 기대값과 다르면 Kernel이 그 요구를 미충족으로 돌려준다. Host가 같은 작업의 수정을 시작하고, 새 프로세스 조회와 필요한 회귀 시험이 통과한 리비전에서 `done`을 받는다. |

**채택 기준**은 계획서 1회 전달, 사용자의 추가 진행 지시 0회, 모델의 Kernel 운영 작업 0회, 요구별 실행 증거와 Kernel 완료 판정이다. 실제 Host의 턴·도구 기록에서 이를 확인한다. 생산성 비교에는 같은 계획서·초기 트리·모델 설정·권한에서 측정한 총 도구 호출, 모델 턴, 토큰, 실행 시간을 사용한다.

## 5. 기존 새 세션·핸드오프 기능을 공통 루프에 연결

기존 [loop-handoff.ts](../../../../src/host/kernel/loop-handoff.ts)는 `saveKernelLoopHandoff`로 작업 상태·증거·다음 작업을 문서화하고, `continueKernelCodexLoop`에서 `fresh: true`로 후속 세션을 시작한다. [MCP 보고 경로](../../../../src/kernel/bridge/mcp.ts)는 보고 정산과 현재 턴 종료 후 이 기능을 호출하도록 이미 연결돼 있다.

현재 저장 조건은 완료된 Step에서 다음 구현 Step으로 넘어가는 경계다. 후속 턴 실행은 읽기 전용으로 구성돼 있다. 새 `plan-runner`는 이 경로를 사용하지 않고 자체 인계와 동일 스레드 수정 재개를 구현했다. 이번 작업은 기존 핸드오프 생성·새 세션 실행을 공통 Host 루프로 통합하고, 동일 작업 수정과 통합 수정의 경계에도 적용하며 실제 쓰기 실행을 연결하는 것이다.

2026-12-04 적용 원칙. 하나의 루프는 새 모델 세션에서 작업 수행 → Host의 결과 수집 → Kernel의 완료 판정까지다. 남은 작업이 있으면 Host가 핸드오프를 갱신하고 다음 새 세션을 시작한다. 같은 작업의 수정, 다음 순차 단계, 병렬 결과의 통합 수정에도 이 원칙을 적용한다. 한 루프 내부에서는 모델이 여러 도구 호출로 구현·디버깅을 수행한다.

Host는 매 루프마다 `thread/start`로 새 세션을 만들고 요청 원문, 요청별 완료 기준 목록, 최신 핸드오프, 해당 작업에 필요한 프로젝트 지식을 입력한다. Run과 작업트리의 진행은 지속하며 각 루프의 실행은 별도 Attempt로 기록한다.

핸드오프에는 현재 리비전과 관련 변경, 충족된 완료 기준과 증거 참조, 남은 기준, 실패한 시험의 기대값과 관찰값, 다음 수행 작업, 개발자가 내린 중요한 판단을 담는다. 확정된 사실과 아직 확인할 가설을 명시한다. Host가 Git·실행·Kernel 상태에서 사실을 채우고 모델은 Host가 관찰할 수 없는 설계 이유만 보충한다. 기존 핸드오프 문서를 각 경계의 최신 상태로 갱신하고 다음 세션에는 최신 상태에 필요한 내용을 전달한다.

인수 실행에서는 각 루프의 세션 ID가 달라지는지, 새 세션 입력에 해당 요청과 최신 완료 기준·핸드오프가 포함되는지, 이전 대화 이력의 자동 재개 없이 남은 작업을 수행하는지 확인한다. 핸드오프의 완료 표시는 Kernel의 실제 판정과 증거에서 생성한다. 핸드오프 크기나 캐시 히트율은 사전 통과 조건으로 강제하지 않고 실측 `usageReceipt`를 바탕으로 조정한다.

### 함께 적용하는 경량 최적화 (새 시스템 미추가)

- **실패 가설 기록(Dead-End Journal) + 정체 감지**: 핸드오프에 직전 Attempt의 실패 오류 시그니처와 시도 요약을 포함해 새 세션이 같은 실패를 반복하지 않게 한다. 기존 `detectStepStagnation`([work-cursor.ts](../../../../src/kernel/run/work-cursor.ts#L629))이 정체를 감지하면 경고 또는 `blocked`로 전환한다.
- **프롬프트 프리픽스 바이트 안정성**: `attemptId`·`sessionId`·타임스탬프·핸드오프 등 가변 정보는 동적 테일로 격리하고, Attempt 간 정적 프리픽스 일치를 단위 테스트 1건으로 보호한다.
- **기존 테스트 훼손 경량 Diff 신호**: Host가 수집하는 Git diff에서 기존 테스트 파일의 `.skip` 추가·단언 삭제를 경량 검사(<5ms, LLM 호출 0회)로 포착해 경고한다.
- **실제 진입점 행동 테스트 지시**: 신규 행동 테스트 작성 시 핵심 저장소·프로세스 재시작 경계를 Mock으로 우회하지 않고 실제 진입점으로 단언하도록 개발 턴 지시에 반영한다.

## 6. 완료 기준 목록의 기존 기능 매핑 및 후속 로드맵 분리

Kernel의 Task Contract에는 `acceptance`와 `evidencePlan`이 있고, `applyEvidencePlans`와 `report.evidencePlans`를 통해 검증 계획을 보완할 수 있다. `obligation-compiler`는 이를 검증 의무로 연결하고 `trust-authority`가 증거의 현재 유효성과 요구 충족을 판정한다. 요청별 완료 기준 목록은 이 데이터를 사람이 읽을 수 있게 보여주는 형태로 구현한다. [기존 계약과 증거 계획 갱신](../../../../src/kernel/task/task-contract.ts)

전체 기능별 기존 구현, 새 계획서 경로의 연결 상태, 실제 수정 범위는 [기능 매핑 검수표](LOOP-FUNCTION-REVIEW.md)에 정리했다. 본 문서의 인수 항목은 실제 동작을 확인할 기준이며 구현 완료의 증거는 아니다.

### 이번 작업 범위 밖 (별도 후속 로드맵)

실제 한 건 완주와 대체된 중복 코드 정리가 끝난 뒤 별도 계획으로 진행한다.
1. 멀티 프로바이더(Claude·Gemini) 어댑터의 동일 단일 루프 편입
2. 근거 기반 Kernel 코어(`control-plane`·`state-store`) 분해 및 지식 서브시스템 생산자·소비자 매핑 후 정리
3. Raw Trace Lake + `improvement-pair` 기반 자가진화(파라미터 카나리·코드 자동 PR) 플랫폼
4. On-Demand 외부 벤치마크(동일 모델 기준 오픈소스 하네스 A/B 비교) 프로토콜 실행
