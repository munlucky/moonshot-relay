---
title: SQLite 외래키 CASCADE 테이블 재구성 및 기존 컬럼 이관 순서
date: 2026-12-08
problem_type: migration
component: run-store
severity: P1
tags: [sqlite, foreign-keys, cascade, migration, data-loss]
---

## 문제 상황

`src/storage/run-store.ts`는 `slices·attempts·verifications → runs` 및 `verifications → attempts`의 `ON DELETE CASCADE` 외래키를 사용한다. 테이블 재구성 마이그레이션에서 두 가지 치명적 함정이 확인되었다.

1. 트랜잭션 안에서 `PRAGMA foreign_keys = OFF`를 실행하면 SQLite에서 무시되어 `DROP TABLE` 시 자식 행이 연쇄 삭제된다.
2. 새 테이블(`decision_calls`)을 만들면서 기존 컬럼(`attempts.jev_decision_json`)을 이관 없이 제거하면 과거 판단 기록과 출처 연결(`source_attempt_id`)이 영구 유실된다.

## 해결 원칙

1. `PRAGMA foreign_keys = OFF` / `ON` 전환은 반드시 마이그레이션 트랜잭션 **바깥**에서 수행하고, 완료 후 원복한다.
2. 테이블 재구성은 `CREATE new → INSERT/COPY → DROP old → RENAME new` 순서를 사용한다.
3. 컬럼 제거 전에 복구 가능한 기존 데이터를 새 원장으로 이관한다(없는 이력은 추측해 생성하지 않음).
4. `PRAGMA foreign_key_check`가 빈 결과임을 확인한 뒤 `PRAGMA user_version`을 올리고 `COMMIT`한다.
5. 테스트는 빈 DB가 아니라 **기존 결정·대기 Run·검증 행이 들어 있는 DB 복사본**에서 이관·재실행·중간 실패 롤백을 검증한다. (참고: `node:sqlite`의 stderr `ExperimentalWarning`을 실패로 오인하지 않는다.)
