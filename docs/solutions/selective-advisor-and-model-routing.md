---
title: 역할별 모델 분리와 선택적 어드바이저(consult_advisor) 라우팅 전략
date: 2026-12-08
problem_type: model_routing
component: jev-judge
severity: P1
tags: [advisor, model-routing, codex, claude, antigravity, cost-optimization, usage]
---

## 배경 및 핵심 문제

모호성 검증·설계 판단 품질을 높이려고 모든 Jev 호출(또는 `preparation` 전체)을 고비용 상위 모델에 고정하면, 단순 파일 확인이나 통상적 슬라이스 전환까지 불필요한 지연과 비용이 발생한다. 반대로 모든 판단을 가벼운 모델에만 맡기면 복잡한 설계 분기나 상충 근거에서 잘못된 계약을 확정해 더 큰 구현 재작업을 유발한다.

## 제공자별 공식 패턴 대조 (2026-12 기준)

| 제공자 | 공식 패턴 | Relay v2 적용 판단 |
| :--- | :--- | :--- |
| **Codex** | 어려운 작업에 상위 모델(Astra), 일상 코딩에 기본 모델(Sol); App Server `model/list`로 지원 effort 조회 | 기본 Jev·워커 기본 모델 + 필요 시 상위 모델 이관 비교. 모델 ID·effort 하드코딩 금지 |
| **Claude Code** | `opusplan`(단계 고정 분리) vs. **Advisor Tool / `/advisor`**(기본 실행 모델이 주도하다 필요 시에만 상위 모델 호출, 도구 미사용·전략 반환) | 단계 고정(`opusplan`) 대신 **선택적 이관(Advisor)** 채택. Relay 이관과 제공자 내장 advisor 중복 활성화 금지 |
| **Antigravity / DeepMind** | Orchestrator(세션 중 Planner↔Executor 동적 제어 전환, 실패·마찰 시 Planner 재에스컬레이션), AlphaEvolve(Flash 넓은 탐색 + Pro 깊은 추론) | 정적 1회 라우팅이 아닌 **관측 기반 동적 이관** 원리 채택 |

## 채택한 설계 원칙

1. **Jev 역할 ≠ 고비용 모델 고정**
   - 기본 Jev가 일반 판단을 처리하고, 어려운 설계 대안·상충 근거 해석·조사 후에도 방향을 정하기 어려운 경우에만 `consult_advisor { question }`로 상위 모델에 현재 판단을 이관한다.
   - 어드바이저는 별도 지휘 계층이 아니라 **현재 Jev 판단을 수행하는 모델의 교체**이며, 결과를 바로 집행한다(기본 Jev 재검토 왕복 없음, 어드바이저 내부에서 재이관 미노출).
2. **문제 유형 3분리 (비용 낭비 차단)**
   - **정보 부족** → `investigate` (로컬 근거 수집을 선행; 읽지 않은 파일 문제는 모델을 키워도 해결되지 않음)
   - **근거 없는 사용자 선택** → `ask_user` (제품·범위 결정은 상위 모델이 추측할 영역이 아님)
   - **충분한 근거 위의 추론·설계 한계** → `consult_advisor`
3. **정적 자동 승격 금지**
   - 단계명(`preparation`/`final_gate`), 연속 실패 횟수(N회), 난이도 점수 계산기 기반의 자동 모델 승격 규칙을 코드에 넣지 않는다.
4. **원장·예산·관측 연결**
   - 기본 Jev의 `consult_advisor`와 어드바이저 결정은 `decision_calls`에서 동일 `sourceAttemptId`와 `parentCallId`로 연결해 덮어쓰지 않으며, 이관 중 예산 소진·장애 시 대기 판단을 유지해 기본 Jev부터 재시작하지 않게 한다.
   - `StructuredReadOnlyTurnOutcome`에 실제 `usage`를 전달하고, **(A) 기본 모델만 / (B) 모든 Jev 상위 모델 / (C) 선택적 이관** 3구성을 같은 사례에서 품질(질문 누락·계약 품질·재작업)과 비용(토큰·시간)으로 실측 비교해 조정한다.
