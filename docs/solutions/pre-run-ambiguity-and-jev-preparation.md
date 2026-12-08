---
title: 작업 전 모호성 해소와 Jev preparation 루프 편입 설계
date: 2026-12-08
problem_type: architecture_design
component: jev-judge
severity: P1
tags: [preparation, ambiguity, jev, action-set, decision-calls, attempts, run-context]
---

## 배경 및 핵심 문제

v2 전환 과정에서 구 v1의 사전 모호성 대기(`plan-intake`)가 제거되면서, 채팅 스킬이 계약을 단독 추론해 확정하고 런타임은 구현부터 시작하는 책임 공백이 생겼다.

### 기각한 대안과 이유
1. **`acceptanceCriteria.length === 0` 거부(기계적 선조건):** 현행 CLI 계약은 `SOT.md` 원문(`sotMarkdown`)을 전달하므로 정상 계약도 해당 배열이 비어 있다. 또한 로더 오류는 `startRun` 이전에 실패할 뿐 사전 `ask_user`로 연결되지 않는다.
2. **채팅 스킬 지침 보완만으로 해결:** 지침은 관측→판단→재관측의 동적 실행 연결을 만들지 못한다. 조사 결과가 초안과 충돌하거나 사용자 답변으로 전제가 바뀔 때 이를 다룰 런타임 경로가 끊긴다.
3. **고정 다단계 인테이크 파이프라인(조사→질문→계획→승인):** v1의 과잉 스캐폴딩을 재도입한다. 명확한 요청까지 불필요한 왕복을 강제한다.

## 채택한 아키텍처 결정

1. **작업 전 `preparation` 단계의 Jev 루프 편입**
   - 요청 원문(`--request-file`)과 선택적 계약 초안을 받아 Jev가 직접 조사·추가 조사(`investigate`)·사용자 질문(`ask_user`)·계약 활성화(`begin_execution`)를 동적으로 선택한다.
   - 읽기 전용 모호성 탐지와 코드 구현을 분리한다(UA-Multi / ClarifyCodeBench의 *Reasoning Paradox*: 강한 코딩 능력이 곧 모호성 탐지 능력을 보장하지 않음).
2. **모호성 2-필터 (CLARITI 원칙)**
   - **Task Relevance:** 해석에 따라 구현 결과·사용자 가시동작·수용 판단이 실제로 달라지는가?
   - **User Answerability:** 저장소·기존 합의 조사로 알 수 있는 사실이 아니라 사람이 결정해야 하는가?
   - 두 조건을 모두 만족하고 선택 근거가 없을 때만 `ask_user`를 선택하며, 이미 결정·위임된 사항은 재확인하지 않는다.
3. **행동 의미 분리 및 단일 허용 집합**
   - 읽기 전용 조사(`investigate`, 최소 `{ report }` 출력)와 코딩 세션 유지(`continue_session`)를 분리해 같은 이름으로 다른 실행기를 암묵 분기하지 않는다.
   - `allowX` 불리언 조합이나 phase별 스키마 복제를 금지하고, 현재 실행 사실(phase·정착 상태·어드바이저 설정)에서 **허용 행동 집합을 단일 권위로 계산**해 스키마·파서·집행기가 공유한다.
4. **원장·문맥 무결성 분리**
   - `attempts`는 구현·변경 보존 시도 전용으로 유지하고, Jev 판단과 읽기 전용 조사는 `decision_calls`(`kind=judgment|investigation`)에 분리 기록해 워커 `attempt_number`와 `WorkerSignalParseStatus` 의미를 오염시키지 않는다.
   - `RunContext`는 명시적 `executionPhase` 판별자를 사용하고, `preparation`에서 빈 `TaskContract`나 가짜 슬라이스를 합성하거나 `final_gate`로 오표시하지 않는다.
   - 종료가 확인된 `preparation`의 더티 Worktree는 자동 보존 커밋을 만들지 않고 변경 경로·diff·HEAD 사실을 Jev에 전달한 뒤, 계약·슬라이스가 활성화된 시점에 기존 보존 경계로 인계한다.
5. **모든 phase의 사용자 답변 Jev 재판단 통일**
   - `preparation`·`slice_execution`·`final_gate` 모두 사용자 답변을 워커에 직행시키지 않고 Jev 재판단으로 돌려 전제 변경과 계약 반영을 판단하게 한다.
