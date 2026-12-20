# O01-6 · 강제 종료와 응답 유실

**53개 경로 × 네 정책, 212회 실행의 3,364단계가 일치했다.** 송신·수신
PostgreSQL 서버를 분리하고 실제 Outbox 폴러 프로세스를 강제 종료했다.
재시작한 폴러는 리스가 유효한 동안 같은 이벤트를 다시 발행하지 않았다.
리스 만료 후에는 이전 수신 업무가 이미 커밋된 경우에도 재발행했다.
이때 수신 업무를 한 번만 확정하려면 수신 시스템의 보호가 필요했다.

## 관측 결과

각 칸은 정책별 53개 중 해당 결과가 발생한 경로 수다. 회차 오류는
승인한 토큰과 실제 재등록한 실패 토큰이 다른 경우, 업무 중복은 같은
업무 키로 두 건이 커밋된 경우다. 마지막 세 열은 최종 송신 상태다.

| 정책 | 회차 오류 | 업무 중복 | 최초 결과 복구 | 지문 충돌 | 보류 | SENT | FAILED | PENDING |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A · 이벤트 ID | 2 | 29 | 0 | 0 | 0 | 52 | 1 | 0 |
| B · 실패 토큰 대조 추가 | 0 | 29 | 0 | 0 | 0 | 52 | 1 | 0 |
| C · 완료 기록 조회 추가 | 0 | 23 | 4 | 2 | 0 | 46 | 7 | 0 |
| D · 수신 업무 고유 키와 최초 지문·결과 보존, 증거 부족 시 보류 | 0 | 0 | 18 | 9 | 3 | 36 | 14 | 3 |

- 네 정책 모두 실제 실패 회차별 재등록 커밋은 최대 한 번이었다. 정책마다 이미 소비한 승인의 영수증을 21회 재조회했다. 정책 A에서는 아직 소비하지 않은 F1 승인이 F2를 변경했다.
- C의 중복 23건 중 7건은 폴러 강제 종료 후 자동으로 재발행한 경로다. 이때는 운영자의 완료 조회를 거치지 않는다. 다른 16건에서는 조회 이후에 업무가 커밋되거나 과거 조회 결과로 재전송했다.
- D의 최종 `FAILED` 14건은 재등록 전 조회로 기존 결과를 복구한 4건, 지문 충돌 6건, 고유 키도 전체 롤백 증거도 없어 보류한 3건, 권한이 바뀌어 미소비 승인이 거부된 1건이다. 조회로 결과를 복구해도 송신 행을 자동으로 `SENT`로 바꾸지 않는다.
- D의 나머지 충돌 3건은 `PENDING`으로 끝났다. 강제 종료 자체는 실패 횟수를 올리지 않았다. 재발행한 폴러가 처음으로 실패를 보고해 `retry_count=1`이 됐고, 한도 2에 도달하기 전이라 실패 토큰이 없었다. 다음 자동 재시도는 이 경로 밖이다.

## 장애 지점과 경로

[AnTT 경로](Crash.antt)와 [별도 JS 열거](coverage.mjs)가 명령열과 키 가용성을
각각 생성한다. 단계 수는 한 정책 기준이다. 전송 A·B는 초기 전송 두 번,
R·S는 재전송, x·y·z는 서로 다른 승인을 뜻한다.

| 경로 | 개수 | 단계 | 검증한 순서 |
| --- | ---: | ---: | --- |
| `sender` | 9 | 156 | 재등록 준비 후 세 가지 장애 × 동일 승인 재호출, 대기 중인 y의 재개, 권한 회수·재발급 |
| `generation` | 2 | 50 | F1 커밋 후 종료 또는 응답 유실, R의 재실패, 소비·미소비 F1 승인과 새 F2 승인 대조 |
| `receiver` | 18 | 234 | 지문 두 종류 × 수신 A의 세 가지 장애 × 완료 조회 전·후와 재전송 중 |
| `response` | 6 | 132 | 수신 R의 세 가지 장애 뒤 타임아웃과 F2 발급, 현재 조회와 과거 스냅샷 대조 |
| `unprotected` | 3 | 66 | 업무 고유 키가 없는 상태에서 R의 결과가 불명이고 완료 조회가 비어 있는 경우 |
| `both` | 4 | 88 | 재등록과 수신 업무가 각각 커밋된 뒤 양쪽에서 종료 또는 응답 유실, 과거 스냅샷 조회 |
| `worker` | 11 | 115 | 수신 시작 전, 재등록 건의 수신 커밋 후, SENT 후의 세 대조군과 지문 두 종류 × 최초 전송 종료 시점·결과 네 가지 |
| 합계 | 53 | 841 | 각 정책에 동일 입력 적용 |

### 커밋과 응답을 구분하는 방법

| 명령 | 실제 처리 | 호출자가 받은 결과 |
| --- | --- | --- |
| `crashBefore` | 준비된 송신 변경 또는 수신 INSERT를 커밋하기 전에 전용 PostgreSQL 세션을 강제 종료한다. DB가 미커밋 변경과 잠금을 정리한다. | `unknown` |
| `crashAfter` | 명시적 COMMIT의 성공을 실험 제어기가 확인한 뒤 전용 세션을 강제 종료하고 호출자에게 결과를 넘기지 않는다. | `unknown` |
| `loseReply` | 세션을 유지한 채 COMMIT 후 애플리케이션 응답만 버린다. | `unknown` |

한 번의 전체 실행에서 송신 세션을 36회, 수신 세션을 80회 강제 종료했다.
[세션 제어기](../postgres/fixture.mjs)는 해당 실험의 연결 객체와 DB·사용자·
애플리케이션 이름·PID를 대조한 뒤 `pg_terminate_backend`를 실행한다.
종료 오류 `57P01`, 기존 PID 소멸, 새 연결의 PID 변경을 확인한다.
세션을 유지하고 응답만 유실시킨 경우는 송신 24회와 수신 44회다.
통신 회선의 패킷 유실과 COMMIT 도중의 불확정 시점은 재현하지 않았다.

### 폴러 프로세스 강제 종료

[자식 프로세스](child.mjs) 안에서 [실제 워커](../paths/worker.mjs)가
`OutboxEmitter.emit`과 `OutboxPoller.poll`을 호출한다. [부모 프로세스](process.mjs)는
발행 콜백에 도달하면 응답을 기다리게 하고 수신 측의 트랜잭션을 별도로
제어한다. `A.claim`은 콜백 진입 후 수신 DB로 넘기기 전까지다.

1. `worker.kill`은 이번 테스트가 만든 폴러에 `SIGKILL`을 보낸다. 종료 신호와 전용 DB 세션 소멸을 확인한다. 수신 DB에서 진행 중인 A는 별도 명령으로 커밋하거나 롤백한다.
2. `worker.restart`는 새 Node.js 프로세스와 DB 연결로 폴러를 시작한다. 종료 전후와 재시작 후의 이벤트 상태·처리 토큰·리스 만료 시각을 대조한다.
3. `worker.probe`에서 처리 중인 행은 19회, 이미 `SENT`인 행은 10회 폴링한다. 10회마다 실행되는 패키지의 정기 복구 검사를 포함한다. 총 800회 모두 발행이 없었다.
4. `worker.expire`는 멈춘 시도의 이벤트·기존 처리 토큰·만료 시각을 확인한 뒤 해당 행의 `lease_expires_at`만 과거로 바꾼다. 행은 여전히 `PROCESSING`이다. `S.reclaim`에서 20번째 실제 폴링이 만료 행을 회수하고 새 토큰으로 발행한다. 기존 토큰과 다른지 검사한다.

한 실행에서 이벤트 212건을 생성하고 발행 콜백 645회, 결과 보고 605회를
확인했다. 차이 40건은 발행 응답 대기 중 프로세스를 종료한 건이다. 모두
만료 후 다시 획득했다. 나머지 강제 종료 4건은 `SENT` 이후였고 재발행은
없었다. 각 경로의 단계는 명시한 명령 단위이며 `probe` 내부 폴링은 한 단계로
묶었다. [실행 집계](results.json)에 호출 수와 정책별 결과를 기록했다.

## 차이가 드러난 단계

- **재등록 커밋 전후** — `sender/before/race`와 `sender/after/race`에서 12단계에 y가 x를 기다린다. 13단계 응답은 모두 `unknown`이다. 커밋 전 종료라면 F1과 미소비 승인이 남아 15단계에 y가 재등록한다. 커밋 후 종료라면 관찰자에게는 이미 `PENDING`과 x의 영수증이 보인다. y는 14단계에 `stale`을 받고 x는 16단계에 영수증을 복구한다.
- **과거 승인 오용** — `generation/lost`의 15단계에 F2가 발급된다. 16단계 x의 영수증 재조회는 F2를 유지한다. 20단계에 A만 미사용 F1 승인 y로 F2를 재등록한다. B·C·D는 22단계에 새 승인 z로 진행한다.
- **응답 두 건 유실** — `both/lost/lost`의 11단계에 송신 재등록, 13단계에 수신 R의 업무가 확정된다. 14단계 타임아웃으로 F2가 생긴다. 17단계의 과거 스냅샷은 비어 있다. 21단계에 D는 `result-R`을 복구하고 A·B·C는 업무를 두 번 확정한다. 네 정책 모두 마지막 22단계에는 `SENT`다.
- **롤백 증거의 범위** — `unprotected/before`에서 A·B의 롤백을 확인한 뒤 R이 커밋 전에 종료된다. 수신 원장은 비어 있지만 송신자는 R의 결과를 모른다. D는 18단계에 수동 확인으로 넘긴다. 같은 장애에서 고유 키가 있는 `response/before/read`는 새 승인으로 진행해 22단계에 업무 한 건과 `SENT`를 남긴다.
- **지연 커밋과 리스 회수** — `worker/changed/during-send`의 2단계에 폴러를 종료하고 5단계에 리스를 만료시켰다. D에서 6단계에 새 시도 S의 INSERT가 A를 기다렸다. 7단계에 A가 커밋하자 8단계에 S는 지문 충돌을 반환하고 최초 결과를 보존했다. 9단계에 D는 `PENDING`, A·B·C는 중복 업무 두 건과 `SENT`를 기록했다.

## 현재 재현

Node.js 22 이상, 개발 의존성(`npm ci`), Docker로
`sh verification/o01/postgres/run.sh --crash`를 실행한다.
DB 실행기는 [고정한 입력과 기대값](../frozen/README.md)을 읽는다.
Rattle·AnTT 신규 적용은 중단했으며 아래 생성 절차는 최초 실험 기록이다.

## 최초 생성과 대조

저장소 루트에서 Node.js 22 이상, 개발 의존성(`npm ci`), Docker,
[AnTT와 antt-core](../antt/README.md#도구가-없는-경우)를 준비한다.
실행 파일이 PATH에 있으면 첫 줄은 생략한다.

```sh
export ANTT_BIN_DIR="$PWD/../actions/verification/p08/antt/.tools"
node verification/o01/crash/generate.mjs
node --test verification/o01/crash/generate.historical.mjs
sh verification/o01/postgres/run.sh --crash
```

앞의 두 Node 명령은 DB 없이 실행한다. [DB 실행 스크립트](../postgres/run.sh)는
`postgres:16-alpine` 컨테이너 두 개를 임의 비밀번호·루프백 포트·임시 데이터
디렉터리로 생성한다. 기존 `DATABASE_URL`은 읽지 않는다. 이번 실행이 시작한
자식 프로세스와 전용 세션에만 장애를 주고 종료 시 컨테이너를 정리한다.

### 관측 파일과 참조 MIR 대조

```sh
work=$(mktemp -d)
node verification/o01/crash/generate.mjs --inputs > "$work/inputs.jsonl"
node verification/o01/crash/generate.mjs --expected > "$work/expected.jsonl"
O01_TRACE_FILE="$work/observed.jsonl" \
O01_FULL_TRACE_FILE="$work/full.jsonl" \
O01_RESULTS_FILE="$work/results.json" \
  sh verification/o01/postgres/run.sh --crash
cmp "$work/expected.jsonl" "$work/observed.jsonl"
shasum -a 256 "$work"/*.jsonl
```

JSONL은 한 줄에 한 정책의 한 경로를 기록한다. 객체의 키를 재귀적으로
정렬하며 마지막 줄에도 LF를 붙인다. DB 실행기는 출력 파일을 덮어쓰지 않는다.
`observed.jsonl`에는 AnTT와 대조한 항목을, `full.jsonl`에는 각 시도의 상태,
관측 결과, 승인 소비와 권한까지 기록한다.

[Rattle 준비 절차](../rattle/README.md#재현)에 따라 고정한 소스
`3237c1496bb7566637d2bacf51c67d8c984d4e56`의 `rattle/`을 `RATTLE_ROOT`로 지정하고
위 관측 파일을 사용한다.

```sh
node verification/o01/crash/mir.mjs "$work/observed.jsonl" > "$work/mir.json"
node --test verification/o01/rattle/verify.historical.mjs
```

[참조 MIR 대조](mir-results.json)는 승인 검사 376회, 송신 전이 884회, 수신
전이 641회를 실행했다. Rattle 참조 프런트엔드가 생성한 MIR에 기존 AnTT
해석기와 계약 검사를 적용했다. 프로세스와 리스, 응답 전달은 호스트가 제어한다.
[공식 Rattle 전체 빌드](../rattle/build-preflight.txt)는 기존 자원 제약으로 미완료다.

### 회귀 검사

```sh
node --test verification/o01/model.test.mjs verification/o01/paths/generate.historical.mjs \
  verification/o01/rounds/generate.historical.mjs
O01_TRACE_FILE="$work/baseline.jsonl" sh verification/o01/postgres/run.sh
node verification/o01/antt/verify.mjs --trace "$work/baseline.jsonl" > "$work/proofs.json"
sh verification/o01/postgres/run.sh --paths
sh verification/o01/postgres/run.sh --rounds
npm test -- --runInBand
```

O01-6 생성·경로 테스트 8개, 기존 모델·AnTT 경로·Rattle 테스트 25개와
패키지 단위 테스트 339개가 통과했다. O01-2·4·5·6의 DB 대조도 각각 통과했다.
O01-2 관측으로 검사한 O01-3 증명 결과, O01-4·5의 DB 결과 JSON과 O01-5 참조
MIR 결과가 기존 파일과 일치했다.

## 실행 기록과 검증 범위

기준 커밋은 `2f9bae1`이다. macOS arm64, Node.js 24.11.1, pg 8.20.0,
PostgreSQL 16.16을 사용했다. Docker 이미지 ID는
`sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663`이다.
최종 두 번의 실행에서 관측 파일, 전체 상태 파일, 결과 JSON이 각각 바이트
단위로 같았다. 별도 생성한 기대값도 실제 관측 파일과 일치했다.

| 실행 | 송신 클러스터 | 수신 클러스터 |
| --- | --- | --- |
| 1 | `7721210047737458723` | `7721210048817958947` |
| 2 | `7721210309006426147` | `7721210309494001699` |

| 기록 | SHA-256 |
| --- | --- |
| 입력 212행 | `15aa90a712d8b39dc79e23ea20f46dd134c618f533ae909971ad17e80d63a2ad` |
| AnTT·JS·참조 MIR·PostgreSQL 각 212행 | `9c01c4593bca120b121b2d2e4775a06dd524c39425f7ebdd0ba24483a08453cb` |
| 전체 상태 212행 | `5df6e899d797e4320c7827013941c5c46e4c2ac08ba1547dd3a292d392286aad` |

- [생성기](generate.mjs)는 [O01-3의 전이](../antt/src/Lib.antt)와 [공용 드라이버](../paths/Paths.antt)를 사용한다. `act`와 `walk`에서 양쪽 영수증은 실제 확정 결과로 갱신하고 다음 보고에는 전달된 응답만 사용한다. 토큰·업무 키 검사 세 조합에 각각 `antt check --no-cache`, `antt print`, `antt-core --kernel new`를 실행했다. 각 조합에서 선언 131개 승인, 거부·미완성 0개, 코어 항 454개였다. `antt nf --whole --no-cache`로 기대값을 계산했다.
- [실행기](../paths/execute.mjs)에는 명령과 설정만 전달한다. [송신](../postgres/sender.mjs)은 실제 테이블·토큰 트리거와 `getFailure`, `retry` 또는 `retryIfUnchanged`를 사용한다. [수신](../postgres/receiver.mjs)은 업무 변경과 최초 지문·결과를 한 행에 저장한다. D의 키 보호 경로에는 `UNIQUE (tenant_id, action_id, effect_type)`을 설치한다. 과거 조회에는 사전에 고정한 REPEATABLE READ 스냅샷을 쓴다.
- [단계별 대조](../paths/check.mjs)는 명령·응답, 행 상태·실패 횟수·실패 토큰·리스, 재등록 준비와 승인 토큰, 양쪽의 커밋 목록과 최초 결과를 비교한다. 별도 관찰 연결에서 커밋된 행을 읽고 잠금 대기는 `pg_blocking_pids`로 확인한다. UUID는 실제 SQL 대조 후 표시용으로 정규화한다. 준비·대기 및 전달한 응답은 실행기가 추적한다. 최초 불일치 시 정책·경로·단계와 해당 지점까지의 명령을 출력한다.
- 한 테넌트·이벤트·업무 키와 명시한 유한 순서에 대한 결과다. 재시도 한도 2, 고정 지연 0, 배치 크기 1을 사용했다. 실패 토큰 비재사용, 승인 소비와 영수증의 원자적 기록, 수신 키와 결과 보존을 가정한다. 권한·영수증·업무 원장은 실험용 호스트 구현이다.
- [P01~P07 증명](../antt/README.md)은 추상 상태 전이에 적용된다. 이번 실행은 운영체제·PostgreSQL의 장애 복구나 TypeScript·SQL 전체의 동치를 증명하지 않는다. DB 서버나 호스트 자체의 중단, WAL 복구, 실제 브로커와 네트워크, 자연 시간 경과와 하트비트 경합, 영수증 만료, 외부 효과와 무한 장애에서의 진행은 검증하지 않았다.
