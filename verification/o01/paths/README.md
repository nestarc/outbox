# O01-4 · AnTT 생성 경로와 실제 Outbox 대조

**54개 경로를 네 정책으로 실행한 216회, 3,332단계에서 불일치는 0건이었다.**
[O01-3의 `step`](../antt/src/Lib.antt)으로 계산한 기대값과 독립된 두
PostgreSQL 서버에서 얻은 관측값을 단계마다 비교했다. 정책 C는 완료 기록을
조회해도 10개 경로에서 업무가 중복됐다. D는 중복 없이 최초 결과를 6회
복구했고, 안전하게 재전송할 근거가 없는 2건을 보류했다.

## 현재 재현

Node.js 22 이상, 개발 의존성(`npm ci`), Docker로
`sh verification/o01/postgres/run.sh --paths`를 실행한다.
DB 실행기는 [고정한 입력과 기대값](../frozen/README.md)을 읽는다.
Rattle·AnTT 신규 적용은 중단했으며 아래 생성 절차는 최초 실험 기록이다.

## 최초 생성과 대조

저장소 루트에서 Node.js 22 이상, 개발 의존성, 로컬 Docker와
[O01-3에서 사용한 AnTT 도구](../antt/README.md#도구가-없는-경우)를 쓴다.
최초 설치 시 `npm ci`를 실행한다. 두 실행 파일이 PATH에 있으면
`export`를 생략한다.

```sh
export ANTT_BIN_DIR="$PWD/../actions/verification/p08/antt/.tools"
node verification/o01/paths/generate.mjs
node --test verification/o01/paths/generate.historical.mjs
sh verification/o01/postgres/run.sh --paths
```

앞의 두 Node 명령으로 DB 없이 생성 결과와 JS 모델을 검사할 수 있다.
마지막 명령은 [실행 스크립트](../postgres/run.sh)가 만든
`postgres:16-alpine` 컨테이너 두 개에서 대조한다. 임의의 비밀번호와 루프백
포트, 임시 데이터 디렉터리를 사용한다. 기존 `DATABASE_URL`은 읽지 않는다.
종료할 때 이번 실행에서 만든 두 컨테이너를 제거한다.

### 실행 기록을 남기는 방법

```sh
work=$(mktemp -d)
node verification/o01/paths/generate.mjs --inputs > "$work/inputs.jsonl"
node verification/o01/paths/generate.mjs --expected > "$work/expected.jsonl"
O01_TRACE_FILE="$work/observed.jsonl" \
O01_FULL_TRACE_FILE="$work/full.jsonl" \
O01_RESULTS_FILE="$work/results.json" \
  sh verification/o01/postgres/run.sh --paths
cmp "$work/expected.jsonl" "$work/observed.jsonl"
shasum -a 256 "$work"/*.jsonl
```

JSONL 한 줄이 한 정책의 한 경로다. 각 객체의 키를 재귀적으로 정렬하고
마지막 줄에도 LF를 붙인다. DB 실행기는 위 세 출력 파일을 덮어쓰지 않는다.
`observed.jsonl`에는 AnTT와 대조한 필드, `full.jsonl`에는 JS 모델과 대조한
전체 스냅샷을 저장한다. 예를 들어 재전송 중 A가 커밋한 경로는 다음처럼 읽는다.

```sh
node --input-type=module - "$work/observed.jsonl" <<'JS'
import { readFileSync } from 'node:fs';
for (const line of readFileSync(process.argv[2], 'utf8').trimEnd().split('\n')) {
  const { policy, id, steps } = JSON.parse(line);
  if (id !== 'same/commit/during-send' || !['C', 'D'].includes(policy)) continue;
  console.log(policy, id);
  console.table(steps.map((s, i) => ({
    step: i + 1, command: s.command, reply: s.reply.outcome, result: s.reply.result,
    status: s.row.status, token: s.row.failureToken, queues: s.commits.length,
    effects: s.effects.length, first: s.first?.result,
  })));
}
JS
```

기존 단계와 패키지의 회귀 검사도 실행했다. O01-1 테스트 15개, O01-2 대조
1개, O01-4 생성·DB 대조 각 1개와 단위 테스트 339개가 통과했다. O01-3에
O01-2 관측 파일을 지정한 결과는 [기존 기록](../antt/results.json)과 일치했다.

```sh
node --test verification/o01/model.test.mjs
O01_TRACE_FILE="$work/baseline.jsonl" sh verification/o01/postgres/run.sh
node verification/o01/antt/verify.mjs --trace "$work/baseline.jsonl"
npm test -- --runInBand
```

## 실제 관측 결과

첫 표의 수치는 조건에 해당하는 **경로 수**다. 각 정책의 833단계가 모두
일치했다. 재등록 회차 오류는 승인 토큰과 실제 재등록한 실패 토큰이 다른
커밋이다. 업무 중복은 같은 업무 키에 확정된 행이 2개인 경우다.

| 정책 | 회차 오류 | 업무 중복 | 최초 결과 복구 | 지문 충돌 | 수동 확인 | 최종 SENT |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A · 이벤트 ID | 1 | 12 | 0 | 0 | 0 | 50 |
| B · 실패 토큰 대조 추가 | 0 | 12 | 0 | 0 | 0 | 50 |
| C · 완료 조회 추가 | 0 | 10 | 1 | 1 | 0 | 48 |
| D · 업무 고유 키와 최초 지문·결과 보존, 재전송 근거 확인 | 0 | 0 | 6 | 5 | 2 | 42 |

| 정책 | 송신 준비 `applied` | 송신 재등록 커밋 | 수신 업무 커밋 | 송신 잠금 대기 | 수신 잠금 대기 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 66 | 54 | 62 | 24 | 0 |
| B | 65 | 53 | 62 | 24 | 0 |
| C | 63 | 51 | 60 | 24 | 0 |
| D | 61 | 49 | 49 | 24 | 55 |

두 번째 표는 **발생 횟수**다. 정책별로 송신 준비 12건이 롤백됐다.
각 경로에서 실제 실패 회차별 재등록 커밋은 최대 1건이었다. D에서 B가
A의 수신 트랜잭션을 51회, 재전송 R이 4회 기다렸다. D의 최종 `SENT` 수에는
재전송 전에 조회로 복구한 건이나 보류한 건이 포함되지 않는다.

### 차이를 드러낸 경로

- `stale-f1`에서 14단계에 R이 실패해 F2가 발급됐다. 미사용 F1 승인으로 16단계에 재등록을 시도하자 A만 `applied`, 17단계에 `queued`가 됐다. B·C·D는 `stale`을 반환해 F2가 유지됐다.
- `same/commit/during-send`에서 7단계의 완료 조회는 비어 있었다. C는 10단계에 R을 시작했고 11단계 A, 12단계 R 순으로 업무가 두 번 확정됐다. D는 10단계에 실제로 차단됐다가 12단계에 `result-A`를 복구했다. 두 정책 모두 13단계에 `SENT`였다. `changed/commit/during-send`에서 D는 지문 충돌을 반환하고 최초 결과를 유지했다. R의 실패 보고로 F2가 발급됐다.
- `fresh-f2`에서 소비된 x의 영수증을 다시 읽어도 F2는 유지됐다. 새 승인 z로 19단계에 F2 재등록이 커밋됐고 S는 업무를 한 번 확정해 22단계에 `SENT`가 됐다.
- D는 고유 키가 없는 `unprotected`와 `unobserved-rollback`에서 보류했다. `proven-rollback`에서는 A와 B의 롤백 증거를 확보해 R이 한 번 확정했다.

## 경로와 기대값 생성

[Paths.antt](Paths.antt)의 `timings`가 지문 2종, A의 종료 방식 2종,
종료 시점 5개를 조합한다. `shuffle`은 x와 y가 각자 승인 후 조회하는
순서를 보존하면서 6가지로 섞는다. 두 잠금 획득 순서와 선점자 커밋·롤백을
조합해 24개 경합 경로를 만든다. 나머지는 지연 조회, 응답 유실, 권한 변경,
F2 등 7개와 키가 없는 3개다. 경합 2개가 기존 경로와 겹쳐
[O01-1](../README.md)의 32개에 22개가 추가됐다.

[생성기](generate.mjs)는 O01-3의 증명 앞 전이 정의에 경로 코드를 붙여 임시
프로젝트를 만든다. `step` 본문을 유지하고 `tokenCheck`와 `keyGate` 상수만
조합별로 고정한다. `execute`는 초기 상태부터 각 명령을 `drive`에 넘긴다.
실패 발급·요청·재등록 확정·취소·수신 확정은 `step`이 처리한다. `drive`는
승인·조회 당시의 증거, 폴러 상태, 대기와 응답 유실을 추적한다. 최초 결과와
실제 양쪽 커밋 목록은 따로 보관한다.

| 정책 | 일반 경로 51개 | 키 부재 경로 3개 | 판단에 쓰는 근거 |
| --- | --- | --- | --- |
| A | `blind` | `basic` | 두 보호 조건 해제, 조회 무시 |
| B | `blind` | `basic` | 토큰만 대조, 조회 무시 |
| C | `checked` | `lookupOnly` | 토큰과 저장된 조회 결과, 키 제약 없음 |
| D | `checked` | `cautious` | 양쪽 보호 조건 적용, 키 부재 시 토큰 대조 유지와 전체 롤백 증거 요구 |

각 조합에 `antt check --no-cache`, `antt print`, `antt-core --kernel new`를
실행했다. [O01-5](../rounds/README.md)에서 승인과 전송에 회차를 추가한
공용 드라이버로 재검사한 결과는 세 조합 **각각 선언 92개 승인, 거부 0개,
미완성 0개, 코어 항 342개**였다. 네이티브 확장은 사용하지 않았다. Linux에서는 두 커널을
선택한다. `antt nf --whole --no-cache`로 위 항을 정규화하고
[디코더](decode.mjs)가 생성자와 목록을 명령·관측값으로 변환한다.
[입력 검사](coverage.mjs)는 JS 경로의 이름과 별도 경합 열거를 사용해
명령열과 키 가용성의 조합을 확인한다. 정책마다 누락·중복·추가 경로와
순서 차이를 검사한다. JS 모델의 전이 결과는 기대값 생성에 사용하지 않는다.

## 구현과 관측 경계

- [실행기](../postgres/replay.mjs)는 명령열, 정책, 키 가용성만 받는다. [대조 테스트](postgres.integration.mjs)가 [실제 워커 실행](execute.mjs)을 모두 수집한 뒤 [공용 검사기](check.mjs)로 AnTT 기대값을 비교한다. JS 참조 모델과는 승인·권한·전송별 상태까지 포함한 전체 기록을 별도로 대조한다. 최초 불일치 시 정책, 경로, 단계, 해당 명령까지의 입력과 차이를 출력한다.
- [워커 어댑터](worker.mjs)는 고정한 `pg` 연결에 패키지의 SQL과 매개변수를 전달한다. [OutboxEmitter.emit](../../../src/outbox.emitter.ts)으로 이벤트 216건을 커밋했다. [OutboxPoller.poll](../../../src/outbox.poller.ts)을 수동 호출해 1건씩 획득하고 발행 콜백 634회와 결과 보고 634회를 확인했다. 최대 재시도 수는 2, 고정 지연은 0이다. 실패 시 `last_error`, 성공 시 `processed_at`과 처리 권한 해제를 확인한다.
- 발행 콜백은 명령에 맞춰 완료하거나 오류를 던진다. A의 타임아웃이 송신 시도를 끝내도 수신 트랜잭션은 열린다. `sendOther`는 수신 입력에 과거 지문 `h0`을 주입한다. `loseReply`는 송신 커밋 후 응답을 버린다. 이 동작은 전송 계층에서 모사했다.
- [송신](../postgres/sender.mjs)은 실제 테이블·토큰 트리거와 [관리 서비스](../../../src/outbox.admin.service.ts)의 `getFailure`, A의 `retry`, B·C·D의 `retryIfUnchanged`를 사용한다. 호스트가 권한·승인·송신 행을 잠그고 승인 소비와 영수증을 재등록과 함께 커밋한다. [수신](../postgres/receiver.mjs)은 업무 변경과 지문·최초 결과를 한 행에 기록한다. D의 키 보호 경로에서만 `UNIQUE (tenant_id, action_id, effect_type)`을 설치한다.
- 양쪽 관찰 세션은 명령 직후 커밋된 행을 읽는다. 실제 차단은 `pg_blocking_pids`로 확인하고, 대기 문장은 해당 명령에서 다시 수집한다. 커밋과 롤백은 명시적 명령으로 제어한다. 지연 조회에는 미리 고정한 REPEATABLE READ 스냅샷을 쓴다.
- [단계별 비교](compare.mjs)에는 명령·응답, 송신 상태와 실패 횟수, 토큰 발급 수·현재 토큰, 권한 발급 번호, 준비된 운영자와 승인 토큰, 양쪽 커밋 목록, 최초 수신 결과가 포함된다. 식별자는 실제 UUID와 대조한 후 이벤트를 E, 실패 회차를 발급 순서대로 F1·F2로 표시한다. 커밋 전 `applied`와 관찰자에게 보이는 `FAILED`를 함께 검사한다.

## 실행 기록과 검증 범위

기준 커밋은 `2fc0334`다. macOS arm64, Node.js 24.11.1, pg 8.20.0,
PostgreSQL 16.16에서 실행했다. 아래 기록을 처음 저장한 실행의 송신 서버는
`7721196775110070307`(5세션), 수신 서버는 `7721196775885377571`(6세션)이었다.
Docker 이미지 ID는 `sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663`이다.

[results.json](results.json)에 검사한 항 목록, 도구·소스·코어·입력·실행 기록의
SHA-256과 집계를 저장했다. 세 차례 새 컨테이너 쌍에서 같은 관측 해시를
얻었다. 별도로 생성한 기대값과 관측 파일이 바이트 단위로 일치했다.
마지막 두 실행의 전체 스냅샷과 결과 JSON도 각각 일치했다.
O01-4 최초 기록은 커밋 `3bd36bb`에 있다. 당시 선언 91개, 코어 항 336개였다.
O01-5에서 공용 드라이버를 확장해 이 파일의 선언 수와 결과 JSON을 갱신했다.
새 서버 두 쌍에서 다시 실행했고 입력·기대값과 아래 세 해시는 그대로다.

| 기록 | SHA-256 |
| --- | --- |
| AnTT 기대값과 실제 관측값 각각 216행 | `7430f132564d65f9ff54661868044dda2989a128c91aa97937fcdb745e90a4bf` |
| 전체 스냅샷 216행 | `dca643056ebb5a0b49e2e68e1c764a00a820d35a2763635d77e732f5cc172d6c` |
| 기존 32개 경로만 O01-2 순서로 추출한 128행 | `4056733396061a727f3d3fb2a7071d5d827608f873864cccc4bb4fdd23a480fe` |

- 한 테넌트·이벤트·업무 키에서 열거한 유한 실행에 대한 결과다. [P01~P07의 증명](../antt/README.md)은 추상 전이에 적용된다. 경로 생성기와 TypeScript·SQL 전체의 동치, 모든 동시 실행 순서나 영구 장애에서의 진행은 증명하지 않았다.
- 재전송 가능 기간의 영수증 보존, 실패 토큰 비재사용, 선행 전송 목록과 롤백 증거의 신뢰성을 가정한다. 승인·권한 관리와 수신 원장은 실험용 호스트 구현이다. D의 업무 중복 방지에는 수신 시스템의 참여가 필요하다.
- NestJS 전체 부팅, 실제 브로커·Prisma 클라이언트, 별도 프로세스 종료, 리스 만료·갱신 경합, 복제 지연, 기록 만료, 추가 중복 배달, 외부 효과는 다루지 않았다. 두 DB의 원자적 커밋이나 Rattle 구현에 대한 검증도 포함하지 않는다.
