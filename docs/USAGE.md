# Moonshot Relay v2 사용 가이드

모델이 작업 결과를 관측하고 다음 행동을 판단하는 경량 실행 하네스입니다. Codex 워커가 구현을 수행하고, Jev 판단 모듈이 실패·질문·세션 전환·복구 방향을 결정합니다. 오케스트레이터는 사실 수집, 결정 집행, 원장 기록과 Host 검증을 담당합니다.

**설계 기준: 모델이 정확한 사실을 받고, 판단하고, 행동하고, 다시 관측할 수 있는가.**

오류별 복구 규칙과 정적 복원 fallback을 늘리지 않습니다. 코드가 강제하는 경계는 작업 공간 격리, 실행 종료 확인, 공유 모델 호출 예산, 객관 검증에 집중합니다.

## 현재 상태

**M1 실행·복구 루프 구현 완료, 실모델 적용·평가 단계입니다.** v2 전체 로드맵의 완료를 의미하지 않습니다.

- `main`과 루트 `src/`는 v2 전용 구조입니다. 이전 구현은 아카이브 브랜치·태그로 보존합니다.
- Codex 워커 실행·세션 재개, Jev 판단, 선택적 체크포인트 복원, 사용자 질문·답변, 중단 후 재개를 지원합니다.
- 전용 Git Worktree, 시도 커밋, SQLite 원장, Host 검증, 최종 스쿼시와 대상 브랜치 반영을 지원합니다.
- 2026-12-05 확인 기준: 타입 검사·빌드·자동 테스트 **14/14 통과**. 실제 루프·Git·SQLite와 모델 테스트 대역을 사용한 결과입니다.
- 실제 Codex 모델을 사용한 전체 작업의 자율 판단 품질, 완료율, 시간·비용은 아직 검증하지 않았습니다.

## 실행 구조

```text
작업 계약 → Codex 워커 → 실행·Git 사실 수집
                         ├─ 계속 작업 → 워커
                         ├─ 준비 완료 → Host 검증 → 다음 슬라이스 / 최종 검증
                         └─ 실패·질문·모호한 결과 → Jev 판단
                                                  ↓
                          세션 유지 / 새 세션 / 선택 복원 / 사용자 질문 / 대기
                                                  ↓
                                           실행 → 다시 관측
```

| 구성 | 책임 |
| --- | --- |
| 코딩 워커 | 전용 Worktree에서 구현하고 `continue`, `ready`, `question` 신호 반환 |
| 팩트 수집 | 실행 오류, Git 변경, 검증 출력·종료 여부, 문맥 사용량 수집 |
| Jev | 읽기 전용 조사 후 다음 행동 선택. 기본 구현은 Codex 사용 |
| 오케스트레이터 | 공통 문맥 전달, Jev 결정 집행, 원장 기록, Host 검증과 완료 처리 |

워커와 Jev 호출은 재시도를 포함해 같은 예산 경계를 통과합니다. 현재 기본 상한은 연속 실행 루프(`run` 또는 `resume`)당 40회이며, 운영자가 명시적으로 `resume`하면 연속 루프 예산 창은 새로 시작하고 SQLite 누적 호출 수는 그대로 보존합니다. CLI에 예산 변경 옵션은 없으며, 프로그램에서 `LoopRunner`를 구성할 때 변경할 수 있습니다.

## 준비와 빌드

- Node.js `>=24`: 내장 `node:sqlite`, `node:test` 사용
- Git: 커밋이 있는 대상 저장소와 커밋 작성자 설정 필요
- 실모델 실행: `PATH`에서 찾을 수 있는 Codex 실행 파일과 사용 가능한 인증·모델 설정 필요. 어댑터는 `codex app-server`를 실행합니다.

저장소 루트에서 실행합니다.

```powershell
npm ci
npm run typecheck
npm run build
npm run relay -- --help
```

전체 자동 테스트는 `npm test`로 실행합니다. 이 명령에는 빌드가 포함됩니다. 소스를 변경한 뒤 CLI를 실행하려면 다시 빌드합니다.

## 작업 계약 작성

`--contract`로 지정한 디렉터리에 다음 세 파일을 둡니다. 이 작업별 `SOT.md`는 하네스의 설계 원칙을 담은 `docs/SOT.md`와 별개입니다. `SOT.md`와 `ExecPlan.md`는 정규식으로 파싱하지 않고 **원문 그대로** SQLite에 스냅샷해 워커와 Jev에 전달하므로, 한국어·영문 자유 형식으로 작성할 수 있습니다. 기계 판독은 `verification-contract.yaml` 하나만 담당합니다.

**SOT.md**

```markdown
## 목표
greeting.txt에 hello를 기록한다.

## 수용 기준
- greeting.txt의 내용을 trim한 값이 hello다.

## 제약
- 외부 패키지를 추가하지 않는다.

## 비목표
- 사용자 인터페이스는 만들지 않는다.
```

**ExecPlan.md**

```markdown
## Slice 1: greeting — 인사 파일 작성
- greeting.txt를 생성하고 내용을 검증한다.
```

**verification-contract.yaml**

```yaml
taskId: greeting-example
# 대상 저장소에 프로젝트 기준 문서가 있을 때 동적으로 경로 참조 (선택, 문자열 또는 배열)
# projectSot:
#   - docs/SPEC.md
# 필요 시 계약 디렉터리 내 작업 문서 파일명도 재정의 가능 (기본값: SOT.md, ExecPlan.md)
# sotFile: SOT.md
# execPlanFile: ExecPlan.md
slices:
  greeting:
    commands:
      - node -e "if(require('fs').readFileSync('greeting.txt','utf8').trim()!=='hello')process.exit(1)"
# 1슬라이스 작업이면 finalGate를 생략할 수 있으며, 동일 명령을 넣어도 중복 실행하지 않습니다.
# 다중 슬라이스 통합 검증이 필요할 때만 finalGate를 명시합니다.
```

검증 명령은 실행 Worktree에서 동작합니다. 슬라이스 순서와 ID는 `verification-contract.yaml`의 `slices` 키 순서를 따릅니다. 조사·문서화·실기기 확인처럼 객관 셸 검증이 없는 슬라이스는 억지 스크립트나 `git diff --check` 단독으로 채우지 말고 `skipVerification: true`를 명시합니다. Host 검증이 통과하면 최종 `completed` 확정 직전에 Jev가 읽기 전용 최종 수용 검토(`final_acceptance_review`)로 `SOT.md` 및 `projectSot` 충족 여부를 확인합니다.

## 실행과 상태 확인

경로와 실행 ID를 작업에 맞게 바꿉니다. 아래 상태 디렉터리는 실행과 재개에서 동일하게 사용합니다.

```powershell
npm run relay -- run --repo C:/dev/target-project --contract C:/dev/task-contract --state-dir C:/dev/relay-v2-state --run-id greeting-001
npm run relay -- status --run-id greeting-001 --state-dir C:/dev/relay-v2-state
```

| 옵션 | 동작 |
| --- | --- |
| `--model <id>`, `--effort <level>` | 워커와 Jev에 전달. 재개 시 생략하면 원장의 값을 계승 |
| `--state-dir <dir>` | 원장과 실행 Worktree 저장 위치 |
| `--json` | 결과를 한 줄 JSON으로 출력 |
| `run --target-branch <branch>` | 최종 반영 대상 브랜치 지정 |
| `--land` | 완료 결과를 대상 브랜치에 반영 요청 |

상태 경로의 우선순위는 `--state-dir` → `MOONSHOT_RELAY_HOME` → `MOON_RELAY_HOME` → `~/.moonshot-relay`입니다. 그 아래에 `relay.sqlite`와 `worktrees/`를 저장합니다.

`--land`를 생략하면 결과 커밋을 만들고 대상 브랜치에는 반영하지 않습니다. `completed`와 `landed`는 별개입니다. 반영하지 못한 경우 `finalCommitSha`와 `landReason`을 확인합니다. CLI는 완료 전 대기·중단 상태에도 종료 코드 1을 반환하므로 `status`와 `haltReason`을 함께 확인합니다.

## 중단과 재개

| 상태 | 다음 동작 |
| --- | --- |
| `paused_clarification` | Jev의 질문을 확인하고 `resume --answer`로 답변. 질문과 답변을 함께 워커에 전달 |
| `paused_blocked` | 재개 요청 시 차단 사유와 현재 상태를 Jev가 다시 판단 |
| `paused_judge_unavailable` | 재개 시 보존된 상태로 Jev 판단부터 다시 시도 |
| `halted_unsettled` | 종료 미확인 상태. 일반 재개는 읽기 전용 Jev 조사만 수행. 이전 실행의 종료를 확인한 후 `--confirm-settled` 사용 |
| `halted_budget` | 연속 실행 루프의 모델 호출 예산 소진. 운영자 확인 후 `resume` 시 새 루프 예산 창으로 재개(누적 호출 수 보존) |
| `completed` | `finalCommitSha`와 `landed` 확인. 필요하면 `resume --land`로 반영 요청 |

```powershell
# 일반 재개
npm run relay -- resume --run-id greeting-001 --state-dir C:/dev/relay-v2-state

# 사용자 질문에 답변
npm run relay -- resume --run-id greeting-001 --state-dir C:/dev/relay-v2-state --answer "네, 요청한 내용을 추가하세요"

# 이전 실행의 종료를 확인한 후 재개
npm run relay -- resume --run-id greeting-001 --state-dir C:/dev/relay-v2-state --confirm-settled

# 완료 결과 반영
npm run relay -- resume --run-id greeting-001 --state-dir C:/dev/relay-v2-state --land
```

최종 검증 단계에서 Jev의 워커 지시나 사용자 답변이 생기면 워커 실행으로 돌아갑니다. 워커 행동이 없는 최종 검증 직접 재개는 불필요한 모델 호출 없이 진행합니다.

## 채팅 스킬로 실행 (`/moonshot-relay`, `/mr`)

터미널에 명령을 직접 입력하지 않고 채팅 에이전트(Antigravity, Codex, Claude, Qwen)에서 실행하려면 `relay install`로 하네스 런타임과 `skills/` 번들 8개(`moonshot-relay`, `grill-me`, `adversarial-review`, `explain-diff-html`, `agent-browser`, `security-diff-review`, `compound-learn`, `skill-eval`)를 각 에이전트 디렉터리(`~/.gemini/config/skills/`, `~/.codex/skills/`, `~/.claude/skills/`, `~/.qwen/skills/`)에 배치합니다.

- `/moonshot-relay <작업 지시>` 또는 `description`에 포함된 `/mr` 키워드로 호출합니다.
- 스킬은 사용자 요청과 기존 계약을 `relay run` / `relay status` / `relay resume`으로 전달하는 얇은 진입점입니다.
- 실제 Worktree 격리, 워커 실행, Host 검증, Jev 판단과 중단·재개 상태 관리는 모두 `relay` CLI가 전담합니다.

## 하네스 및 계정루트 동기화 (`relay install`)

다른 PC에서 저장소를 `git pull && npm ci && npm run build` 한 뒤 아래 명령으로 `~/.moonshot-relay` 런타임과 4개 에이전트(Antigravity·Codex·Claude·Qwen) 설정을 동기화할 수 있습니다. 기존 `relay.sqlite`·`worktrees/` 등 실행 상태 데이터는 보존됩니다.

```powershell
# 1. 하네스 런타임 + 번들 스킬(`skills/*`)만 동기화 (기본값)
npm run sync:harness

# 2. 하네스 + 스킬 + 4개 에이전트 계정루트 전역 규칙 동기화 (기존 내용 유지 병합: 기본)
npm run sync:all

# 3. 계정루트 전역 규칙을 정본으로 완전 덮어쓰기
npm run sync:all:overwrite

# 4. 변경 예정 미리보기 및 전역 relay PATH 래퍼 연결
npm run relay -- install --scope all --dry-run
npm run relay -- install --scope all --link-bin
```

| 옵션 | 기본값 | 동작 |
| --- | --- | --- |
| `--scope <harness\|all>` | `harness` | `harness`는 런타임+스킬만 반영, `all`은 `profiles/account-root/` 전역 규칙까지 반영 |
| `--rules-mode <merge\|overwrite>` | `merge` | `merge`는 기존 사용자 내용을 유지한 채 마커 블록으로 멱등 병합, `overwrite`는 정본으로 교체 |
| `--runtime <all\|agy\|codex\|claude\|qwen>` | `all` | 동기화 대상 에이전트 런타임 선택 (쉼표 구분 가능) |
| `--dry-run` | 꺼짐 | 파일을 수정하지 않고 변경 예정 목록만 출력 |
| `--link-bin` | 꺼짐 | 전역 npm bin 디렉터리에 `relay` 실행 래퍼 생성/갱신 |

## 문서와 소스

- [SOT](SOT.md): 최상위 설계 원칙과 책임 경계
- [전략 및 로드맵](STRATEGY.md): M1과 후속 마일스톤
- [M1 재개 개선 가이드](M1-RESUME-IMPROVEMENT-GUIDE.md): 재개 경계의 수정 근거와 회귀 검증
- `src/contracts/`: 작업·워커 계약과 정책
- `src/adapters/`: Codex App-Server 연동
- `src/core/`: 사실 수집, Jev, 문맥, 모델 호출 예산, 실행 루프
- `src/workspace/`, `src/storage/`: Git Worktree와 SQLite 원장
- `src/cli/`, `tests/`: CLI와 자동 검증

후속 계획은 M2의 다중 작업·직렬 랜딩 큐·Claude 어댑터, M3의 변경 영향 기반 검증, M4의 실측 기반 정책·온디맨드 스킬 정리입니다. 현재 제공 기능과 구분하며, 세부 범위는 전략서를 따릅니다.

이전 구현은 `archive/v1-final`과 `archive/v2-m1-prototype` 브랜치·태그에서 확인할 수 있습니다. v2 빌드와 실행은 현재 루트의 `package.json`과 `src/`를 기준으로 합니다.
