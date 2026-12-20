# O01-5 · 세 운영자의 경합과 반복 실패

**실제 Outbox와 송신·수신 PostgreSQL에서 44개 경로를 네 정책으로 실행했다.
176회 실행의 6,856단계에서 AnTT, JS 모델, Rattle 참조 MIR과 관측값이 모두 일치했다.**
정책 A는 F1·F2·F3 중 하나에 대한 과거 승인으로 F4를 재등록했다. B와 C는 이
오류를 막았지만, 이전 전송이 F4까지 살아 있다가 커밋하면 업무가 두 번 확정됐다.
D는 최초 결과를 보존하고 지문이 다른 재전송은 충돌로 처리했다.

## 정책별 결과

각 수치는 해당 결과가 한 번 이상 나온 **경로 수**다. 회차 오류는 실제 재등록한
실패 토큰과 승인 토큰이 다른 경우다. 업무 중복은 같은 업무 키의 커밋이 두 건인
경우다. 네 정책 모두 같은 명령열을 받았다.

| 정책 | 회차 오류 | 업무 중복 | 최초 결과 복구 | 지문 충돌 | 최종 SENT |
| --- | ---: | ---: | ---: | ---: | ---: |
| A · 이벤트 ID | 6 | 6 | 0 | 0 | 44 |
| B · 실패 토큰 대조 추가 | 0 | 6 | 0 | 0 | 44 |
| C · 완료 기록 조회 추가 | 0 | 6 | 0 | 0 | 44 |
| D · 수신 업무 고유 키와 최초 지문·결과 보존 | 0 | 0 | 3 | 3 | 41 |

각 정책에서 1,714단계를 대조했다. 세 운영자가 경합한 56회마다 두 명이
동시에 대기했고 모든 대기 요청이 종료됐다. 송신 잠금 대기 112회, 재등록 준비
174회, 준비 후 롤백 76회, 재등록 커밋 98회, 소비한 승인의 영수증 재조회
36회였다. **실제 실패 회차별 재등록 커밋은 최대 1회**였다. A도 이 한도를
지켰으나 6회는 승인한 회차가 달랐다. 최종 상태나 커밋 수만 비교하면 이
오류를 놓친다.

A·B·C는 각각 실패 토큰 98개를 발급했고 업무를 50회 확정했다. D는 수신 잠금
대기 72회, 토큰 발급 101회, 업무 확정 44회였다. D가 `SENT`로 끝나지 않은
3건은 모두 지문 충돌 후 새 실패 토큰 F5를 받은 사례다. 수신 원장에는
최초 업무 한 건만 남았다. [집계와 해시](results.json)에 정책별 합계를 기록했다.

## 추가한 경로

[O01-4](../paths/README.md)의 기존 54개 경로는 별도 회귀 검사로 유지했다.
아래 44개는 추가분이다. 모든 경로에서 전송 A는 타임아웃되지만 수신
트랜잭션을 유지한다. 전송 B를 롤백하고 실패를 보고해 `retry_count=2`인
F1을 만든다. `late` 이외의 경로에서는 이때 A도 롤백한다. 표의 단계 수는
정책 하나를 기준으로 한다.

| 경로 | 개수 | 단계 | 고정한 사건과 바꾼 순서 |
| --- | ---: | ---: | --- |
| `race/{순서}/{롤백 수}` | 24 | 564 | F1에서 x·y·z의 요청 순서 6가지 × 앞에서부터 롤백하는 수 0·1·2·3. 셋 모두 롤백하면 첫 운영자가 같은 승인을 다시 사용한다. |
| `repeat/{순서}` | 6 | 360 | 같은 순서로 F1·F2·F3에서 세 번 경합한다. 회차마다 첫째·둘째·셋째가 차례로 커밋한다. R1·R2는 롤백하고 F3에서 이전 두 영수증을 조회한다. |
| `mixed/{g}-{h}` | 6 | 342 | F4를 잡은 x4 뒤에 미사용 Fg 승인 y와 Fh 승인 z가 대기한다. g와 h는 1·2·3에서 고른 서로 다른 두 회차다. x4를 롤백하고 두 대기 요청을 처리한 뒤 x4로 재시도한다. |
| `late/{지문}/{시점}` | 8 | 448 | A가 열린 상태에서 R1·R2·R3의 롤백으로 F4까지 진행한다. 지문 2종 × 마지막 조회 직후, 두 명이 대기 중일 때, S 전송 중의 세 커밋 시점과 S 전송 중 롤백을 조합한다. |

x·y·z는 운영자를, x2·x3·x4 등은 같은 운영자가 새로 받은 승인 ID를 나타낸다.
전송 A·B는 초기 전송 두 번을 가리키며 정책 A·B와 구별한다.
한 회차의 세 승인은 x·y·z 순서로 발급하고 z·y·x 순서로 조회한다. 권한은
같은 발급 건을 유지한다. 최종 전송 S는 모든 경로에서 실제 발행한다.

### 관측값으로 구분한 사례

- **모든 준비가 취소된 경우** — `race/xyz/3`에서 13단계 x의 준비 후 14·15단계 y·z가 대기했다. 16·18·20단계의 롤백 직후마다 F1과 미소비 승인 세 건이 남았고 영수증은 없었다. x가 다시 준비해 22단계에 커밋했다. 25단계에 `SENT`가 됐다.
- **반복 실패 후 정상 진행** — `repeat/xyz`의 16·35·56단계에 x·y2·z3가 F1·F2·F3을 각각 재등록했다. 41·42단계에 x·y2를 다시 호출해도 F3이 유지됐다. 재등록은 실패 횟수를 보존했다. 60단계에 `retry_count=4`, `SENT`, 업무 한 건이 남았다.
- **과거 승인이 현재 실패를 변경** — `mixed/1-2`의 48단계에 x4가 롤백했다. 정책 A는 49단계에 y의 F1 승인을 받아 50단계에 F4를 재등록했다. B·C·D는 49·51단계에 두 과거 요청에 `stale`을 반환하고 54단계에 x4로 F4를 재등록했다. 네 실행 모두 57단계에 `SENT`가 됐다.
- **최초 전송이 마지막 재전송 중 커밋** — `late/same/during-send`의 53단계에 S가 시작됐다. D에서 S는 실제로 A를 기다렸다. 54단계에 A가 커밋하자 55단계에 D는 `result-A`를 복구했고 A·B·C는 두 번째 업무를 확정했다. `late/changed/during-send`에서 D는 `h0`과 `result-A`를 유지하고 `conflict`를 반환했다. 56단계에 송신 행은 `FAILED`, F5, 실패 횟수 6이었다.

## 현재 재현

Node.js 22 이상, 개발 의존성(`npm ci`), Docker로
`sh verification/o01/postgres/run.sh --rounds`를 실행한다.
DB 실행기는 [고정한 입력과 기대값](../frozen/README.md)을 읽는다.
Rattle·AnTT 신규 적용은 중단했으며 아래 생성 절차는 최초 실험 기록이다.

## 최초 생성과 대조

저장소 루트에서 Node.js 22 이상, 개발 의존성(`npm ci`), Docker,
[AnTT와 antt-core](../antt/README.md#도구가-없는-경우)를 준비한다.
도구가 PATH에 있으면 첫 줄은 생략할 수 있다.

```sh
export ANTT_BIN_DIR="$PWD/../actions/verification/p08/antt/.tools"
node verification/o01/rounds/generate.mjs
node --test verification/o01/rounds/generate.historical.mjs
sh verification/o01/postgres/run.sh --rounds
```

앞의 두 Node 명령은 DB 없이 실행한다. 마지막 명령은 [스크립트](../postgres/run.sh)가
임의의 비밀번호와 루프백 포트, 임시 데이터 디렉터리로 `postgres:16-alpine`
컨테이너 두 개를 만들고 종료 시 정리한다. 기존 `DATABASE_URL`은 읽지 않는다.

### 단계별 기록과 추가 대조

```sh
work=$(mktemp -d)
node verification/o01/rounds/generate.mjs --inputs > "$work/inputs.jsonl"
node verification/o01/rounds/generate.mjs --expected > "$work/expected.jsonl"
O01_TRACE_FILE="$work/observed.jsonl" \
O01_FULL_TRACE_FILE="$work/full.jsonl" \
O01_RESULTS_FILE="$work/results.json" \
  sh verification/o01/postgres/run.sh --rounds
cmp "$work/expected.jsonl" "$work/observed.jsonl"
shasum -a 256 "$work"/*.jsonl
```

JSONL의 한 줄은 한 정책으로 실행한 한 경로다. 객체의 키를 재귀적으로 정렬하고
각 줄 끝에 LF를 쓴다. DB 검사기는 기존 파일을 덮어쓰지 않는다.
`observed.jsonl`은 AnTT와 대조한 항목, `full.jsonl`은 양쪽 전체 상태를 담는다.

[Rattle 실험의 준비 절차](../rattle/README.md#재현)에 따라 고정한 소스
`3237c1496bb7566637d2bacf51c67d8c984d4e56`의 `rattle/`을 `RATTLE_ROOT`로
지정한다. 위의 관측 파일을 그대로 넘긴다.

```sh
node verification/o01/rounds/mir.mjs "$work/observed.jsonl" > "$work/mir.json"
node --test verification/o01/rattle/verify.historical.mjs
```

[참조 MIR 결과](mir-results.json)의 호출 수는 승인 검사 1,480회, 송신 전이
2,763회, 수신 전이 744회다. Rattle 소스의 참조 변환과 AnTT 해석기 검사를
다시 수행했다. [공식 Bazel 빌드](../rattle/build-preflight.txt)는 이전 실험의
자원 제약으로 미완료이며 이 대조로 빌드 성공을 판정하지 않는다.

### 회귀 검사

```sh
node --test verification/o01/model.test.mjs verification/o01/paths/generate.historical.mjs
O01_TRACE_FILE="$work/baseline.jsonl" sh verification/o01/postgres/run.sh
node verification/o01/antt/verify.mjs --trace "$work/baseline.jsonl" > "$work/proofs.json"
sh verification/o01/postgres/run.sh --paths
npm test -- --runInBand
```

모델 15개, O01-4 생성 1개, Rattle 2개, O01-5 생성·경로 검사 7개,
패키지 단위 테스트 339개가 통과했다. O01-2·4·5의 DB 대조도 각각 통과했다.
O01-2 기록으로 재검사한 [O01-3 결과](../antt/results.json)가 기존 파일과
같았고 O01-4의 입력·기대값·관측값과 전체 상태 해시가 유지됐다.

## 실행과 검증 범위

- [Rounds.antt](Rounds.antt)는 [공용 드라이버](../paths/Paths.antt)에 경로를 추가한다. [생성기](generate.mjs)는 O01-3의 `step`을 사용한다. 토큰과 고유 키 검사 조합 세 가지에 각각 `antt check --no-cache`, `antt print`, `antt-core --kernel new`를 실행했다. 각 조합에서 선언 112개 승인, 거부·미완성 0개, 코어 항 362개였다. `antt nf --whole --no-cache`로 명령과 기대값을 계산하고 [별도 명령열 열거](coverage.mjs)로 경로 누락·중복·추가를 검사한다.
- [DB 실행기](../paths/execute.mjs)는 입력과 정책 설정만 사용한다. [실제 워커](../paths/worker.mjs)는 `OutboxEmitter.emit` 176건, `OutboxPoller.poll`의 발행과 결과 보고 각각 744건을 확인했다. 한 번에 한 행을 처리하고 재시도 한도는 2, 지연은 0이다. [송신](../postgres/sender.mjs)은 실제 마이그레이션과 관리 서비스의 `getFailure`, A의 `retry`, B·C·D의 `retryIfUnchanged`를 사용한다.
- 각 승인 ID에 독립된 연결을 둔다. 송신 행을 잡은 채 두 요청을 시작하고 [잠금 검사](../postgres/fixture.mjs)가 `pg_blocking_pids`에서 직접 또는 중간 대기자를 거쳐 보유자에 이르는 경로를 확인한다. 첫 `apply`가 대기하면 다음 `apply`에서 같은 SQL의 결과를 수집한다. 준비 후 명시적 커밋·롤백으로 잠금을 해제한다. 대기 시간으로 순서를 추측하지 않는다.
- [수신](../postgres/receiver.mjs)은 업무와 지문·최초 결과를 한 행에 쓴다. D에만 `UNIQUE (tenant_id, action_id, effect_type)`을 둔다. A가 보유한 키를 기다리는 시도를 롤백할 때는 해당 대기 문장만 취소한다. 타임아웃은 발행 콜백에서 주입하며 수신 A는 별도 명령으로 종료한다.
- [단계별 검사](../paths/check.mjs)는 각 명령의 응답, 송신 행, 재시도 횟수, 승인·실패 토큰, 준비한 승인, 송신 영수증 목록, 수신 최초 결과와 업무 목록을 비교한다. 양쪽의 독립된 관찰 세션이 커밋된 행을 읽는다. 준비·대기 상태는 실행기가 추적한다. JS와는 권한, 승인 소비, 조회, 개별 시도 상태까지 비교한다. UUID는 실제 SQL에서 대조한 뒤 발급 순서로 표시한다. 최초 차이에는 정책, 경로, 단계와 그 지점까지의 명령이 출력된다.
- 한 테넌트·이벤트·업무 키에서 열거한 유한 경로다. 실패 토큰 비재사용, 승인과 영수증의 원자적 기록, 수신 키와 결과의 보존을 가정한다. 승인·권한·수신 원장은 실험용 호스트 구현이다. 과거 승인이 실제 실패와 일치하는지는 정책별로 구분한다.
- [P01~P07 증명](../antt/README.md)은 추상 전이에 적용된다. 이번 실험은 PostgreSQL의 일반적인 잠금 획득 순서나 공정성, 임의 운영자 수·실패 횟수에서의 진행, TypeScript·SQL 전체의 동치를 증명하지 않는다. 프로세스 강제 종료, 네트워크·브로커, 리스 만료, 권한 변경 중 경합, 영수증 만료, 외부 업무 효과는 대상에서 제외했다.

## 실행 기록

기준 커밋은 `397d82d`다. macOS arm64, Node.js 24.11.1, pg 8.20.0,
PostgreSQL 16.16에서 실행했다. Docker 이미지 ID는
`sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663`이다.

| 실행 | 송신 클러스터 · 14세션 | 수신 클러스터 · 8세션 |
| --- | --- | --- |
| 1 | `7721204999151079459` | `7721204999680806947` |
| 2 | `7721205347016208419` | `7721205347714273315` |

새 서버 두 쌍에서 얻은 관측 파일, 전체 상태 파일과 결과 JSON은 각각 바이트 단위로
같았다. 별도 명령으로 생성한 기대값과 관측 파일도 일치했다.

| 기록 | SHA-256 |
| --- | --- |
| 입력 176행 | `683a3118823a0f9e0bea35d2ddd9eaaa59ba78fa0b90d7a7eb76784f47dbe7db` |
| AnTT·JS·참조 MIR·PostgreSQL 관측값 각 176행 | `0c859b83c28d8772aa0ce4a70360583bc95bf24fd21d509e6d44e84c74994358` |
| 전체 상태 176행 | `9f16c6d1dcdc3e6b9c519478c27ab9c9f41bbd7b335ef2a598417a0c03a50e0e` |
