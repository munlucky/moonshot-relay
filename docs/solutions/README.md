# Project Solutions (On-Demand Knowledge)

`moonshot-relay` 개발 중 반복되거나 치명적인 함정·불변식 교훈을 기록하는 온디맨드 지식 저장소입니다.

## 사용 규칙

- **상시 로드 금지:** 이 디렉터리의 파일들을 매 세션 프롬프트에 통째로 넣지 않습니다.
- **온디맨드 검색:** 계획 수립, 마이그레이션, 재개 로직 수정, 적대적 리뷰 시 `rg`로 frontmatter(`component`, `problem_type`, `tags`)를 검색해 관련 노트만 읽습니다.
- **Sensor 우선 승격:** 테스트·타입·린트로 100% 막을 수 있는 항목은 코드 센서로 승격하고, 문서가 더 이상 필요 없어지면 삭제합니다.

## YAML Frontmatter 스키마

```yaml
---
title: 짧은 제목
date: YYYY-MM-DD
problem_type: architecture_design | model_routing | migration | resume_integrity | git_worktree | contract_schema | testing
component: harness | jev-judge | loop-runner | run-store | run-context | run-worktree | cli
severity: P1 | P2 | P3
tags: [keyword1, keyword2]
---
```
