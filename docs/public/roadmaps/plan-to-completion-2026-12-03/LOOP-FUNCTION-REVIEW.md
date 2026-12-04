# Kernel·Relay 기능을 단일 실행 루프에 배치하는 분석

2026-12-04 · 검토 기준 `b4535d1f` · 전략 기준 `5caf5a43` · 정적 소스 검토와 기존 검수 결과를 바탕으로 작성한 구현 제안

## 판단 기준

개발을 수행하는 기능은 적절한 시점에 실행한다. 진행 순서와 완료 여부를 여러 곳에서 다시 판단하는 코드는 한 책임으로 합친다. 사용자가 계획서를 전달한 뒤 모델이 수행하는 일은 코드 탐색·설계·구현·테스트·수정이다. Host는 실행 수명과 세션을 관리하며 Kernel이 반환한 다음 작업을 수행한다. Kernel은 목표·현재 작업·필요한 증거·완료를 관리한다.

## 제거·통합할 대상

| 대상 | 현재 코드에서 확인한 역할 | 처리와 완료 모습 |
|---|---|---|
| 모델의 수동 계약·보고·진행 호출 | Kernel 스킬이 최초 계약 전달, 결과 보고, 필요 시 next 조회를 모델에게 요구한다. | 계획서 Host 경로에서는 접수와 턴 종료 이벤트로 처리한다. 모델의 정상 개발 기록에서 계약 파일·Run ID 검색·보고용 경로 복사가 사라진다. CLI·MCP는 직접 호출자의 어댑터로 사용한다. |
| 실행기별 다음 행동 결정 | plan-runner, host-worker-sessions의 continueJob, loop-handoff가 각각 후속 턴을 진행한다. | 단일 Host 루프만 다음 실행을 시작한다. 기존 함수의 세션 실행·인계 기능은 루프가 호출하는 구성요소로 전환한다. |
| Host가 독자적으로 완료시키는 순차 단계 | plan-runner의 completedSteps는 모델 응답을 받아 중간 단계 완료를 기록한다. 계획서 units는 Kernel Step 계약에 전달되지 않는다. | 계획서의 명시적 단계를 Kernel Step으로 연결한다. 단계 완료는 Kernel의 정산 결과를 사용하고 Host의 목록은 인계용 표시로만 생성한다. |
| 별도 병렬 작업 진행·시험·완료 루프 | plan-parallel-runner가 트랙을 실행하고 자체적으로 통합 시험과 수정 세션을 반복한 뒤 report한다. | 작업트리 준비·병렬 실행·병합 기능을 기존 병렬 실행 경로와 통합한다. 검증과 수정의 다음 행동은 같은 Kernel 상태에서 받는다. |
| Host의 요구 충족 재판정 | buildRequirementOutcomes는 연결된 하드 증거 하나가 fresh/pass면 요구를 verified로 표시한다. | Kernel의 요구별 종합 판정을 출력용으로 투영한다. 모든 관련 의무와 필요한 리뷰가 반영된 결과를 사용한다. |
| 검증 명령 종류로 요구를 대신 연결하는 로직 | 기본 의무가 테스트 종류에 따라 연결되고 병렬 통합은 첫 E2E·통합·단위 명령을 선택한다. | 프로젝트 명령 탐색 결과를 인수 조건의 행동 시험과 연결한다. 해당 요구의 실제 기대값·관찰값을 증거로 기록한다. |
| 실행기마다 새로 조립하는 개발 문맥 | 새 계획서 프롬프트가 기존 모델용 Capsule 투영을 거치지 않는다. | 계획서·현재 작업·기존 지식·검증 결과를 기존 투영 경로에서 조립한다. 첫 실행과 수정·다음 단계가 같은 문맥 생성 방식을 사용한다. |
| 새로운 목표·진행 상태를 메모리에 따로 보관하는 부분 | activeThreadId와 completedSteps가 함수 수명에 종속된다. | 현재 Run·Step·Attempt와 Host 세션 참조를 연결한다. 재개 시 현재 작업을 조회하고 새 세션에 최신 핸드오프를 전달한다. |
| 플랫폼별 방지책을 별도 제품 개선 과제로 확장하는 계획 | 이전 검토에서 프로세스 종료·생존 검사 등이 중심 작업으로 커졌다. | 기존 실행 계층이 담당하도록 귀속한다. 이번 구조 개선의 검수는 실제 계획서의 실행·수정·검증·완료 흐름을 중심으로 한다. |

근거는 [Kernel 스킬](../../../../skills/moon-relay-kernel/SKILL.md), [계획서 실행기](../../../../src/host/kernel/plan-runner.ts), [Worker 후속 실행](../../../../src/host/kernel/host-worker-sessions.ts), [루프 인계](../../../../src/host/kernel/loop-handoff.ts), [새 병렬 실행기](../../../../src/host/kernel/plan-parallel-runner.ts), [기존 병렬 실행기](../../../../src/host/kernel/parallel-dispatcher.ts)에서 확인했다. 파일 전체의 즉시 삭제를 뜻하는 목록은 아니다. 각 책임을 이관한 후 호출자가 사라진 진행·판정 코드를 제거한다.

## 루프에 포함할 실제 작업 기능

| 기능 | 실행 시점과 책임 | 입력 → 결과 |
|---|---|---|
| 계획 접수·변경 반영 | 최초 요청 또는 사용자의 요구 변경 시 Host가 전달하고 Kernel이 반영 | 원문·프로젝트 → 목표·인수 조건·제약·명시된 작업 순서 |
| 작업 분해·순차 진행 | Kernel이 실행할 작업을 선택 | 명시된 단계와 의존 관계 → 현재 Step 또는 실행 가능한 작업 묶음 |
| 기존 지식·코드 문맥 제공 | 개발 턴 시작 전 Kernel과 Host의 기존 컨텍스트 경로 | 현재 작업 → 관련 코드·명령·아키텍처·실패 패턴 |
| 모델·Provider 선택 | 실행할 역할에 맞춰 Host가 선택 | 구현·리뷰 등의 실행 요청 → 모델과 실행 어댑터 |
| 구현·테스트·디버깅 | Host가 세션을 열고 모델이 제품을 개발 | 작업·문맥 → 실제 변경·명령 실행·작업 요약 |
| 세션 연속성 | 매 루프마다 Host가 새 세션을 열고 최신 핸드오프와 완료 기준을 전달 | 현재 작업·증거·핸드오프 → 새 세션의 개발 실행 |
| 병렬 작업·통합 | 실행 가능한 병렬 묶음을 Host가 실행 | 작업별 Git 작업트리 → 통합된 변경과 통합 시험 대상 |
| 변경 수집·결과 귀속 | 작업 턴 종료 후 Host가 수집 | Git 변경·실행 이벤트 → 현재 Attempt의 결과 |
| 기준선·회귀·행동 검증 | Kernel이 필요한 검증을 선택하고 기존 실행 경로로 수행 | 검증할 리비전과 요구 → 요구별 증거·실패 내용 |
| 필요한 독립 리뷰 | Kernel이 해당 의무를 반환했을 때 Host의 기존 리뷰 연결부가 실행 | 검토 대상·인수 조건 → 리뷰 결과와 후속 정산 |
| 수정 작업 구성 | Kernel이 실패·미입증 요구를 작업으로 돌려주고 Host가 실행 | 기대값·실제값·시험 출력 → 모델의 수정과 다음 검증 |
| 사용자 결정·외부 환경 대기 | 진행에 필요한 입력을 Host가 사용자에게 전달 | 현재 작업·필요한 결정 → 응답 후 같은 작업 재개 |
| 완료·납품 | Kernel의 기존 finalization이 수행 | 충족된 요구와 요청된 납품 작업 → 완료 판정·결과 |
| 지식 반영 | 기존 완료 경로의 후보 추출·검토·저장 기능이 수행 | 실제 실행에서 얻은 재사용 가능한 사실 → 다음 작업의 지식 |
| 사용량·효율 기록 | Host가 각 실행에서 기존 기록 경로를 호출 | 턴·도구·시간·토큰 → 같은 과제 전후 비교 자료 |

기존 [Control Plane](../../../../src/kernel/control-plane.ts), [Work Cursor](../../../../src/kernel/run/work-cursor.ts), [컨텍스트 투영](../../../../src/host/kernel/model-capsule-view.ts), [모델 라우팅](../../../../src/host/kernel/host-routing.ts), [리뷰 연결부](../../../../src/host/kernel/lifecycle-bridge.ts), [최종 정산과 지식 반영](../../../../src/kernel/run/finalization.ts), [사용량 기록](../../../../src/host/kernel/usage-receipt.ts)을 사용한다. 지식 자동 추출은 이미 최종 정산 안에 있으며, 새 계획서 경로의 지식 활용 개선은 개발 문맥 연결부터 시작한다.

## 단일 루프의 책임

Host는 Kernel이 제시한 현재 행동을 실행하고 결과를 돌려주는 실행 루프를 소유한다. Kernel은 완료 조건을 확인하고 다음 행동을 선택한다.

```text
계획서 → Kernel의 목표·작업 기록
                  ↓
         Kernel의 현재 행동
                  ↓
Host가 담당 기능 실행
  개발 / 병렬 통합 / 검증 / 필요한 리뷰 / 납품
                  ↓
       관찰한 결과를 Kernel에 전달
                  ↓
        요구와 작업 상태 정산
         ├─ 남은 행동 → 같은 Host 루프
         ├─ 사용자 입력 필요 → 응답 후 같은 작업 재개
         └─ 완료 → 요구별 결과 반환
```

동일한 완료 판정을 Host에 다시 구현하지 않는다. 검증과 finalization이 기존 report 호출 안에서 끝난 경우에는 그 결과의 next를 그대로 사용한다. 모델 턴은 제품 구현·수정 또는 필요한 판단 작업이 있을 때 시작한다.

Run은 전체 목표, Step은 계획서가 명시한 작업 단위, Attempt는 실행과 그 결과의 이력, Capsule은 실행할 문맥, Report는 결과를 Kernel에 전달하는 내부 입력으로 사용한다. 모델에게 이 식별자를 조립하게 하는 절차는 Host에 이관한다. 별도 Step이 필요 없는 계획서는 작업 하나로 실행한다.

## 현재 기능을 연결할 때 함께 고칠 부분

1. 계획서의 모든 필수 요구가 Kernel 계약에 연결돼야 한다. 현재 파서는 본문과 목록이 함께 있으면 목록을 우선한다. 이전 검수에서 “재시작 후 유지” 본문과 “기존 명령 호환” 목록 중 후자만 acceptance에 들어가는 것을 재현했다. 원문에 있는 요구를 유지하고 작업 분해와 요구 추출을 구분한다.
2. 계획서 루프에서 리뷰·추가 검증·최종 정산을 기존 처리 주체에 연결한다. 현재 implement/fix/done 이외의 행동에서 종료되는 분기가 있다.
3. 단계별 상태와 세션 참조를 기존 Run의 작업에 연결한다. 같은 계획서 재개 시 끝난 단계의 요약을 읽고 남은 작업부터 실행한다.
4. 요구별 결과는 Kernel의 판정과 증거에서 생성한다. 사용자가 저장값 유지를 요청했다면 기대값과 새 프로세스의 관찰 결과가 보이도록 한다.
5. 설치 진입 안내와 모델 스킬에 Host 실행 경로를 반영하고, 새 실행기의 토큰·시간 기록을 기존 사용량 기록에 연결한다.

근거는 [계획서 접수](../../../../src/host/kernel/plan-intake.ts), [행동 처리와 결과 생성](../../../../src/host/kernel/plan-runner.ts), [의무 연결](../../../../src/kernel/run/obligation-compiler.ts), [Trust Authority](../../../../src/kernel/proof/trust-authority.ts)에 있다.

## 이행 순서와 확인할 동작

1. 기존 Host 행동 처리와 Kernel의 결과 정산을 공통 루프에 연결한다. 계획서 실행은 이 루프의 최초 입력이 된다. 기존 구현·리뷰·최종 정산 함수를 호출해 한 계획서를 끝까지 진행한다.
2. Host의 순차 목록과 병렬 진행을 Kernel Step에 연결하고 독자 완료 판단을 제거한다. 두 단계 계획서와 병렬 계획서가 같은 현재 작업 조회·결과 전달·후속 실행 경로를 사용한다.
3. 기존 문맥 투영, 요구별 증거, 결과 출력, 새 세션 핸드오프, 사용량 기록을 루프에 연결한다. 모델이 필요한 코드·지식을 받아 개발하고 최종 결과에 실제 요구의 검증값이 나타나는지 확인한다.
4. 기존 CLI 저장 과제로 실제 모델 실행을 확인한다. 저장 → 새 프로세스 조회 → 필요 시 수정 → 회귀 → 완료가 사용자 추가 진행 지시 없이 이어져야 한다. 필수 리뷰가 있는 과제는 같은 루프가 리뷰까지 처리하고, 명시적 순차·병렬 과제는 각 기능의 결과를 같은 Kernel 상태에 반영해야 한다.

채택 기준은 기능별 구현 유무와 함께 전체 작업의 완주, 모델 운영 호출 0회, 요구별 실제 증거, 같은 조건의 실행 시간·토큰이다. 이전 관련 시험 8건 통과는 모의 App Server 기반 증거이며 실제 모델의 전체 완주는 별도로 확인해야 한다.

2026-12-04 세션 정책 갱신. 수정과 후속 작업을 포함해 매 루프는 새 세션에서 실행한다. 상세 입력과 핸드오프 책임은 [실행 계획의 세션 정책](PLAN.md)에 정의한다.

기존 기능 재사용의 구체적 대상은 `loop-handoff.ts`의 `saveKernelLoopHandoff`와 `continueKernelCodexLoop`, MCP의 정산 후 호출 경로다. 현재 Step 간 인계·읽기 전용 후속 턴에 적용된 기능을 공통 루프의 수정·통합·쓰기 실행에 연결한다.

## 계획 전체의 기존 기능 매핑 검수

2026-12-04 · 소스 기준 `b4535d1f`. 아래에서 연결됨은 소스 호출 경로가 존재한다는 의미다. 실제 모델의 전체 작업 완주는 별도 인수 대상이다.

| 계획 항목 | 이미 있는 구현 | 계획서 경로의 현재 상태 | 실제 변경 범위 |
|---|---|---|---|
| 프롬프트·계획 접수 | task-contract의 정규화·계약 개정, Control Plane의 ensureRun·resolveBoundInvocation·startSuccessor. 최근 커밋에 next --plan·plan-intake 추가 | 파일 접수와 Run 연결 구현됨. 본문 요구 누락과 Step 미연결 확인 | 파서의 요구 매핑 수정, 기존 Step 생성에 연결. 단순 프롬프트 입력 방식은 기존 접수에 맞춰 설계 |
| 완료 기준 목록 | acceptance·evidencePlan, applyEvidencePlans, report.evidencePlans, 의무·증거·Trust Authority | 문자열 acceptance와 기본 검증 연결 사용. 요청별 확인 방법을 구체화하는 자동 경로와 읽기 쉬운 목록은 추가 연결 필요 | 기존 상태의 표시와 접수·검증 계획 보완 연결. 별도 완료 상태 저장소를 만들 필요 없음 |
| 계획 변경·재개 | mergeContractRevisionWithBindings·replaceContractRevisionWithBindings, Run 바인딩·재개 | bootstrapPlanRun이 기존 바인딩·개정 사용 | 새 세션의 입력을 현재 Run·Step과 최신 핸드오프에서 구성 |
| 순차 작업 | planRunSteps·buildSyntheticStep, Work Cursor의 현재 Step·Attempt·정산 | 새 runner가 units와 completedSteps로 중간 단계 별도 관리 | 명시적 단계를 기존 Ledger로 전달하고 단계 완료 결과 재사용 |
| 병렬 실행·통합 | parallel-dispatcher의 실행 허용 판정, 작업트리 실행·통합·검증·결과 정산 | 최근 plan-parallel-runner에도 병렬·충돌/시험 수정 구현됨 | 두 경로의 실행·통합 기능을 하나의 작업 상태와 후속 실행 경로에 연결 |
| 개발 턴·Provider | Codex transport와 Codex·Claude·Gemini 어댑터, Host 라우팅 | 새 경로는 Codex 직접 실행 및 모델 선택 연결 | 기존 지원 Provider 기능을 보존하며 첫 통합은 Codex 경로에서 검증. 역할별 라우팅 재사용 |
| 3필드 모델 출력 | 최근 CODEX_PLAN_WORKER_OUTPUT_SCHEMA·parsePlanWorkerOutput | 이미 사용 중 | 신규 스키마 과제를 종료하고 기존 Worker 결과 계약과 어댑터 통합 |
| 실제 변경 수집 | snapshotHostWorkerPatch·observeWorkspaceIdentity·deriveRunChangedPaths | plan-runner가 관찰하고 report가 실제 변경 경로 도출 | 같은 관찰 결과를 공통 루프에 인계. 경로를 모델에게 다시 제출받는 부분 정리 |
| 결과 귀속·보고 | beginAttempt·resolveReportStep·report·settleVerifiedReport | 단일 계획서 경로가 실제 식별자를 붙여 report 호출 | 순차·병렬도 동일 귀속 경로 사용 |
| 새 세션·핸드오프 | saveKernelLoopHandoff·continueKernelCodexLoop·fresh: true·MCP 보고 후 연결 | 기존 Step 간 인계는 있음. 계획서 경로는 자체 인계와 thread/resume 사용 | 기존 핸드오프의 적용 경계를 수정·통합에도 확대하고 새 쓰기 세션으로 연결 |
| 프로젝트 지식·코드 문맥 | context-build·execution-capsule·model-capsule-view의 repositoryContext | 새 계획서 프롬프트가 기존 문맥 투영을 사용하지 않음 | 기존 투영 결과를 새 세션 입력에 연결 |
| 기준선·검증·증거 재사용 | captureBaseline·executeVerification·obligation-compiler·Trust Authority | 기준선과 report 검증 연결됨. 테스트 종류/첫 명령에 의존하는 요구 연결 존재 | 인수 조건의 기존 evidencePlan에 실제 행동 시험 연결 |
| 필요한 독립 리뷰 | lifecycle-bridge의 assess·dispatchReview, MCP 후속 처리, Control Plane의 리뷰 정산 | 새 runner의 implement/fix/done 분기에서 리뷰 연결 누락 | 기존 리뷰 처리 호출 후 반환된 다음 행동을 공통 루프가 소비 |
| 수정 반복 | host-worker-sessions의 continueJob, 최근 plan-runner의 자동 fix | 이미 구현됨. 현재 수정은 동일 스레드 재개 | 실행 주체를 단일화하고 기존 새 세션·핸드오프 정책 적용 |
| 사용자 결정·대기 | blocked 상태·사유, 승인 API, Run 재개 | 새 CLI가 사유 반환. 실행 중 응답 수신·동일 Run 재개 UX는 완성 확인 안 됨 | 기존 상태와 재개 기능에 사용자 입력 경로 연결. 이를 기존 완성 기능으로 표현하지 않음 |
| 완료·납품·지식 저장 | finalizeRun·finalization, Git closeout, 구조화 지식 후보 추출·검토·저장 | report가 기존 finalization 호출. 지식 자동 추출도 그 안에 있음 | 기존 완료 결과 소비, 사용자가 요청한 납품 조건 연결. 지식 저장 엔진 추가 불필요 |
| 요구별 결과 출력 | Trust Authority의 의무 충족·증거·coverage, 기존 model-view | 새 buildRequirementOutcomes가 독자 판정 | 기존 판정을 읽기 쉬운 결과로 투영하고 관찰값·증거 참조 표시 |
| 사용량·효율 | buildUsageReceipt·recordModelUsage, 기존 loop-handoff의 기록 호출 | 새 runner가 transport 사용량을 기존 기록에 연결하지 않음 | 같은 기록 API로 각 새 세션 사용량 전달 |
| 설치·스킬 진입 안내 | profile-build·profile-install, Kernel 스킬·CLI | 새 CLI 기능 존재. 모델 스킬은 수동 계약·보고 방식 안내 | Host 계획서 경로와 직접 호출 경로의 사용 안내를 실제 실행에 맞춰 갱신 |

추가 확인한 소스는 [계약 개정과 증거 계획](../../../../src/kernel/task/task-contract.ts), [Step 계획](../../../../src/kernel/run/step-planner.ts), [프로젝트 컨텍스트](../../../../src/kernel/context-build.ts), [실행 Capsule](../../../../src/kernel/run/execution-capsule.ts), [설치 프로필](../../../../src/kernel/profile-install.ts)이다. 표의 나머지 소스는 앞 절의 링크에서 확인할 수 있다.

검수 결과, 계획의 대부분은 기존 기능의 연결·통합 또는 최근 구현의 수정이다. 추가 설계가 필요한 부분은 자유로운 요청에서 완료 기준과 확인 방법을 구체화하는 접수, 그 목록의 사용자 표시, 기존 기능들을 매번 새 세션으로 이어주는 공통 실행 조립이다. 기존 핸드오프·완료 판정·지식 저장·검증 실행·병렬 실행을 각각 새 엔진으로 만드는 과제로 해석하지 않는다.
