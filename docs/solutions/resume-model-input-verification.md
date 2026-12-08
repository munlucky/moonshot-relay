---
title: 중단·재개 검증은 DB 저장이 아니라 실제 모델 입력 복원까지 확인
date: 2026-12-08
problem_type: resume_integrity
component: loop-runner
severity: P1
tags: [resume, clarification, jev, model-input, testing]
---

## 문제 상황

`paused_clarification`에서 사용자 답변을 저장한 뒤 예산 소진이나 `paused_judge_unavailable`로 중단되었다가 재개할 때, 답변 행이 `clarification_questions` DB 테이블에는 남아 있지만 실제 다음 Jev 호출의 입력 프롬프트에는 질문과 답변이 누락되는 P1 결함이 발생했다. 기존 테스트는 DB 보존만 확인해 이 결함을 놓쳤다.

## 해결 원칙

1. 질문/답변 원문(`clarification_questions`)과 다음 실행 지시(`pendingPrompt`)를 분리하고, 대기 판단이 참조하는 질문·답변·원래 출처 시도를 재개 시 복원한다.
2. 연속 중단(`답변 저장 → 예산 소진 → 재개 → Jev 불능 → 재개`) 회귀 테스트에서는 DB 상태만 assertion하지 않고 **모의 Jev 어댑터가 실제로 전달받은 입력(`prompt`/`context`)에 질문 원문과 사용자 답변이 포함되어 있는지** 직접 검증한다.
