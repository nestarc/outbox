# O01-2 · 송신·수신 PostgreSQL에서 지연 커밋 재현

**독립된 PostgreSQL 두 대에서 [O01-1](../README.md)의 32개 경로를 정책별로
실행했다. 128회 실행, 1,748단계에서 모델과 다른 관측값은 없었다.**
실패 토큰 대조와 수신 완료 조회를 조합한 정책 C에서도 10개 경로에서 업무가
중복 확정됐다. 정책 D에서는 같은 키에 대한 수신 커밋이 최대 한 번이었다.

## 재현

Node.js 22 이상, 저장소의 개발 의존성, 실행 중인 로컬 Docker가 필요하다.
저장소 루트에서 실행한다. 처음 설치할 때는 `npm ci`를 먼저 실행한다.

```sh
node --test verification/o01/model.test.mjs
sh verification/o01/postgres/run.sh
npm test -- --runInBand
```

[run.sh](run.sh)는 매번 `postgres:16-alpine` 컨테이너 두 개를 만든다.
임의의 비밀번호와 `127.0.0.1`의 동적 포트, 임시 데이터 디렉터리를 사용한다.
기존 `DATABASE_URL`은 사용하지 않는다. 종료 시 이번 실행에서 만든 컨테이너만
제거한다. 첫 실행에 이미지 다운로드가 필요할 수 있다.

### 관측 기록 저장과 조회

아래 명령으로 같은 검사를 실행하면서 정책·경로당 한 줄로 전체 관측 기록을
저장할 수 있다. 기존 파일은 덮어쓰지 않는다. 예시는 재전송 중에 A가 커밋하는
경로의 정책 C와 D를 비교한다.

```sh
trace_dir=$(mktemp -d)
O01_TRACE_FILE="$trace_dir/o01.jsonl" sh verification/o01/postgres/run.sh
node --input-type=module - "$trace_dir/o01.jsonl" <<'JS'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const data = readFileSync(process.argv[2], 'utf8');
console.log(createHash('sha256').update(data).digest('hex'));
for (const line of data.trimEnd().split('\n')) {
  const { policy, id, trace } = JSON.parse(line);
  if (id !== 'same/commit/during-send' || !['C', 'D'].includes(policy)) continue;
  console.log(policy, id);
  console.table(trace.map(({ command, reply, sender, receiver }, i) => ({
    step: i + 1, command, outcome: reply.outcome, result: reply.result,
    status: sender.row.status, token: sender.row.failureToken,
    queues: sender.commits.length, effects: receiver.commits.length,
  })));
}
JS
```

## 실행 결과

기준 모델은 커밋 `d4aacbb`이다. Node.js 24.11.1, pg 8.20.0, PostgreSQL 16.16에서
실행했다. O01-1 테스트 15개, O01-2 대조 테스트 1개, 기존 단위 테스트 339개가
통과했다. 아래는 **한 번의 전체 실행**에 대한 결과다.

| 정책 | 일치 단계 | 잘못된 회차 재등록 | 업무 중복 | 최초 결과 복구 | 지문 충돌 | 수동 확인 | 최종 SENT |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A · 이벤트 ID | 437 / 437 | 1 | 12 | 0 | 0 | 0 | 28 |
| B · 실패 토큰 추가 | 437 / 437 | 0 | 12 | 0 | 0 | 0 | 28 |
| C · 완료 조회 추가 | 437 / 437 | 0 | 10 | 1 | 1 | 0 | 26 |
| D · 수신 고유 키·지문·결과 보존과 보호 근거 확인 | 437 / 437 | 0 | 0 | 6 | 5 | 2 | 20 |

일치 단계 이외의 열은 해당 조건이 나타난 경로 수다. 아래 표는 실제 커밋과
차단을 확인한 횟수다. `applied` 이후 각 정책의 `race-rollback`에서 한 건씩
롤백했다. 네 정책 모두 실제 실패 회차별 재등록은 최대 한 번이었다.

| 정책 | 재등록 준비 | 송신 재등록 커밋 | 수신 업무 커밋 | 송신 잠금 대기 | 수신 잠금 대기 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 33 | 32 | 40 | 2 | 0 |
| B | 32 | 31 | 40 | 2 | 0 |
| C | 30 | 29 | 38 | 2 | 0 |
| D | 28 | 27 | 27 | 2 | 33 |

새 컨테이너 쌍으로 재실행했을 때도 정규화된 관측 기록의 SHA-256이 일치했다.
아래 서버 식별자는 JSONL을 저장한 실행의 값이다. 컨테이너와 서버 식별자는
실행마다 달라지며 관측 기록의 해시에는 포함되지 않는다.

| 항목 | 기록 |
| --- | --- |
| Docker 이미지 ID | `sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663` |
| 송신 서버 | `o01_sender` · `7721190425048162339` · 세션 5개 |
| 수신 서버 | `o01_receiver` · `7721190425657139235` · 세션 6개 |
| 관측 JSONL | 128행, 1,134,962바이트 · SHA-256 `4056733396061a727f3d3fb2a7071d5d827608f873864cccc4bb4fdd23a480fe` |

## 커밋 시점과 실제 관측

[실행기](replay.mjs)는 [경로 생성기](../model.mjs)의 입력 순서, 정책 이름,
`keyAvailable`만 받아 두 DB를 초기화한다. 각 경로의 DB 실행을 마친 뒤
`simulate`로 기대값을 계산한다. 각 단계에서 명령, 응답, 송신과 수신의 전체
스냅샷을 대조한다. 불일치 시 정책·경로·단계·명령을 표시하고 실패한다.
명령이 거부돼 후속 연산을 실행할 수 없는 `skipped`도 대조한다.

- **세션 분리** — [연결과 잠금 확인](fixture.mjs)에서 `pg_control_system()`의 서버 식별자가 서로 다르고 서버 내 각 연결의 PID가 고유한지 확인한다. 서버마다 별도 관찰 세션으로 각 명령 직후의 커밋된 행을 읽는다. 양쪽 DB를 묶는 트랜잭션은 없다.
- **송신** — [송신 실행기](sender.mjs)는 [Outbox 테이블](../../../src/sql/create-outbox-table.sql)과 [토큰 트리거](../../../src/sql/enable-failure-tokens.sql)를 설치한다. [관리 서비스](../../../src/outbox.admin.service.ts)의 `getFailure`로 검토한다. A는 같은 트랜잭션에 연결한 쿼리 어댑터로 `retry`를 호출하고 B·C·D는 `retryIfUnchanged`를 호출한다. 승인과 권한을 잠그고 실제 실패 토큰을 `SELECT ... FOR UPDATE`로 읽는다. 준비한 세션 안에서는 `PENDING`, 토큰 제거, 승인 소비와 영수증을 확인한다. 독립 관찰 세션에는 커밋 전까지 기존 `FAILED`가 보인다.
- **수신** — [수신 실행기](receiver.mjs)는 전송마다 별도 세션에서 업무 원장에 `INSERT`를 시작한다. 원장 행 자체가 업무 변경이며 지문과 결과가 함께 저장된다. D에서 키 보호가 가능할 때만 `UNIQUE (tenant_id, action_id, effect_type)`를 설치한다. 응답이 없는 A를 열어 둔 채 B를 보낸다. B가 차단되면 `pg_cancel_backend`로 B의 쿼리만 취소하고 SQLSTATE `57014`를 확인한 뒤 B를 롤백한다.
- **순서 제어** — A를 종료하는 명령을 승인 직후, 조회 직후, 송신 준비 직후, 송신 커밋 직후, R의 수신 시작 직후에 각각 배치한다. 지문 2종과 커밋·롤백 2종을 조합한 20개 경로와 [나머지 12개 경로](../README.md)를 실행한다. 경합 시 `pg_blocking_pids`에서 실제 차단 PID를 확인해야 `waiting`으로 기록한다. 5초의 대기 확인 한도와 20초의 SQL 제한은 오류 감지용이다. 커밋 순서는 명시적 `COMMIT`과 `ROLLBACK`으로 제어한다.

### 어떤 차이가 관측됐나

| 경로 | DB에서 확인한 순서와 결과 |
| --- | --- |
| `same/commit/after-read` | 7단계에 조회가 비어 있고 8단계에 A가 커밋했다. 10단계에 송신 재등록이 확정됐다. 12단계에 C는 `result-R`을 추가했고 D는 `result-A`를 복구했다. 13단계에는 둘 다 `SENT`였다. |
| `same/commit/after-queue` | 송신 커밋 후 A가 확정됐다. C의 수신 커밋은 2건, D는 1건이었다. |
| `same/commit/during-send`, `same/rollback/during-send` | D에서 R의 INSERT가 A를 기다렸다. A 커밋 후에는 R이 새 READ COMMITTED 문장으로 최초 결과를 읽었다. A 롤백 후에는 R이 직접 확정했다. 변경 지문을 포함한 R의 대기 4회와 B의 대기 29회가 수신 대기 33회다. |
| `changed/commit/during-send` | D에서 A의 `h0 → result-A` 확정 후 R의 `h1`은 충돌했다. 원장은 1건 그대로였고 실패 보고 후 송신은 `FAILED/F2`였다. |
| `lagging-read` | A가 쓰기 전에 REPEATABLE READ 세션에서 빈 스냅샷을 고정했다. A 커밋 뒤에도 이 세션은 빈 결과를, 관찰 세션은 A의 업무 1건을 읽었다. |
| `race-commit`, `race-rollback` | y가 x의 송신 행 잠금에서 대기했다. x 커밋 뒤 같은 대기 문장이 재개되면 y는 `stale`, 롤백 뒤에는 `applied`였다. 각각 송신 재등록은 1건이었다. |
| `stale-f1`, `fresh-f2` | 미사용 F1 승인으로 재실패한 F2를 바꾼 정책은 A뿐이었다. 소비된 x의 영수증을 읽으면 F2가 유지됐다. 새 승인 z는 네 정책에서 모두 F2를 재등록했고 S가 업무 1건을 확정했다. |
| `unprotected`, `unobserved-rollback`, `proven-rollback` | D에서 수신 고유 키 없이 결과가 불명인 두 경로는 보류했다. A와 B의 롤백을 모두 확인한 경우에만 R을 보내 1건을 확정했다. |

## 검증 범위

- 송신 행·실패 토큰·승인·권한·전송 결과·재등록 영수증과 수신 원장은 SQL로 읽었다. 이벤트 UUID는 원래 행과 대조해 `E`로, 실제 실패 UUID는 발급 순서에 따라 `F1`, `F2`로 변환했다. 비교용 이름은 SQL 조건에 넣지 않는다. JSONL은 정책, 경로 ID, 단계별 관측을 담으며 객체 키를 정렬해 저장한다.
- 수신 조회 응답, 처리 중인 세션, 준비·대기 상태는 실행기가 수집한 값이다. 대기하던 문장의 결과는 다음 해당 명령에서 수집한다. 차단이 풀린 직후의 `waiting` 표시는 마지막으로 확인한 상태다. 원장의 삽입 순서와 확정 순서가 일치하는 이번 경로에서만 행 ID 순서를 사용했다.
- 워커의 행 획득과 성공·실패 보고는 테스트 SQL로 구동했다. [O01-4](../paths/README.md)에서는 같은 실행기에 실제 발행기와 폴러를 연결했다. 송신 경합은 호스트의 행 잠금에서 발생한다. 실제 폴러의 타이머·리스 갱신, 관리 API의 UPDATE만으로 발생하는 잠금 경합, NestJS 전체 실행은 범위 밖이다.
- `loseReply`는 실제 송신 커밋 뒤 응답을 버린다. 재요청 시 권한이 유지되면 저장한 영수증을 돌려주고 회수됐다면 거부한다. 소켓 단절이나 프로세스 종료는 발생시키지 않았다. 지연 조회는 오래된 스냅샷으로 재현했으며 복제 지연을 측정하지 않았다.
- 승인·영수증·수신 원장은 실험용 호스트 구현이다. 재전송 기간 내 기록 보존과 완전한 선행 전송 목록을 가정한다. 기록 만료, 추가 중복 배달, 외부 시스템의 효과, 임의 길이 이력, AnTT·Rattle 증명은 검증 범위 밖이다.
