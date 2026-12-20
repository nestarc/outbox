# O01 · 이전 전송이 뒤늦게 커밋될 때의 조건부 재시도

**현재 검증 방침 (2026-12-20)** — 새 작업에 Rattle과 AnTT를 적용하지 않는다.
기존 증명·반례·실험 자료는 보존한다. 저장소 루트에서 `node --test`를 실행하면
패키지 설치 없이 참조 모델 15개, [고정 JSONL·SHA-256 검사](frozen/README.md) 7개,
O01-7~9의 모델·완료 판정 12개가 실행된다. 실제 Outbox와 PostgreSQL 대조는
개발 의존성과 Docker를 준비한 뒤 실행한다.

## O01-7~10 완료 판정

| 단계 | 결과 |
|---|---|
| [O01-7 Inbox 보존](retention/README.md) | 184회, 1,744단계 일치. 수신 근거를 잃으면 자동 재전송이 운영자 보류를 거치지 않고 중복될 수 있다. |
| [O01-8 네 패키지 연동](workflow/README.md) | 18회, 131단계 일치. 송신 승인·처리 권한·실패 회차와 독립된 수신 업무 확정을 대조했다. |
| [O01-9 정상 처리](progress/README.md) | 51회, 400단계 일치. 배송 20건, 결과 복구 10건과 필요한 차단 21건을 구분했다. |
| [O01-10 제품 반영 및 릴리스 검토](release/README.md) | 운영 문서를 수정하고 설치한 로컬 패키지에서도 위 2,275단계를 확인했다. |

새 단계의 입력과 기대값은 각 폴더에서 독립적으로 고정했다. O01-4~6의
기준 파일은 그대로 유지한다. 전체 재현 순서는 [완료 보고서](release/README.md)에 있다.

## O01-1~6 재현

```sh
node --test
# npm ci 후 Docker를 사용할 수 있는 환경에서 실행
sh verification/o01/postgres/run.sh
sh verification/o01/postgres/run.sh --frozen
```

DB 실행기는 `*.integration.mjs`를 명시적으로 선택한다. 과거 도구를 사용하는
테스트는 `*.historical.mjs`로 보존했다. 필요한 도구와 개별 실행 명령은
[O01-4](paths/README.md), [O01-5](rounds/README.md), [O01-6](crash/README.md),
[Rattle 실험](rattle/README.md)에서 확인할 수 있다.

**B의 롤백과 빈 완료 조회만으로는 재전송이 안전하다고 판단할 수 없다.**
A의 수신 트랜잭션이 여전히 커밋할 수 있다. 조회 직후 A가 커밋한 사례에서
실패 토큰과 완료 기록을 모두 검사한 정책 C도 업무를 두 번 확정했다.
정책 D는 같은 업무 키로 경합한 뒤 최초 결과를 복구했다. 결과가 불명이고
수신 측 중복 방지를 확인하지 못하면 수동 확인으로 넘겼다.

[O01-2 PostgreSQL 대조](postgres/README.md)에서 독립된 두 서버에 같은 입력을
실행했다. 128회 실행의 1,748단계가 모두 이 모델과 일치했다.
[O01-3 AnTT 검증](antt/README.md)에서는 P01~P07을 명세하고, 실패 토큰 대조와
수신 업무 고유 키를 하나씩 제거해 O01-2의 반례를 재현했다.
[O01-4 실제 Outbox 대조](paths/README.md)에서는 AnTT로 생성한 54개 경로를
네 정책으로 실행했다. 두 PostgreSQL 서버의 관측값과 AnTT의 기대값이
3,332단계 모두 일치했다.
[Rattle 실험](rattle/README.md)에서는 참조 프런트엔드가 생성한 MIR을
AnTT로 해석해 `step`과 유한 이력의 대응을 증명하고 같은 3,332단계를
대조했다. 공식 Rattle 컴파일러의 전체 검증 빌드는 환경 제약으로 남아 있다.
[O01-5 다중 운영자 경합과 반복 실패](rounds/README.md)에서는 세 운영자가
같은 행을 두고 경합하고 이전 전송이 F4까지 살아 있는 경로를 추가했다.
새 경로 44개를 네 정책으로 실행한 6,856단계에서 실제 Outbox와 두 DB의
관측값이 AnTT, JS, Rattle 참조 MIR과 일치했다.
[O01-6 강제 종료와 응답 유실](crash/README.md)에서는 실제 폴러 프로세스와
전용 DB 세션을 강제 종료하고 커밋 전후의 복구를 확인했다. 새 경로 53개를
네 정책으로 실행한 3,364단계가 모두 일치했다. 운영자의 완료 기록 조회만으로는
폴러가 리스 만료 후 자동으로 재발행할 때 업무 중복을 막을 수 없었다.

## O01-1 참조 모델 재현

저장소 루트에서 Node.js 22 이상으로 실행한다. 모델은 Node 내장 모듈만 쓴다.
Node.js 24.11.1에서 [모델 테스트](model.test.mjs) 15개가 통과했다.

```sh
node --test verification/o01/model.test.mjs
```

다음 명령은 같은 경로에서 정책별 응답, 각 단계 직후의 두 커밋 수와 최종 기록을
출력한다. `id`를 아래 표의 경로 이름으로 바꿔 다른 사례도 재현할 수 있다.

```sh
node --input-type=module <<'JS'
import { policies, schedules, simulate } from './verification/o01/model.mjs';
const id = 'same/commit/after-read';
const path = [...schedules()].find(p => p.id === id);
for (const policy of Object.keys(policies)) {
  const { trace, sender, receiver } = simulate(path.commands, policy, path);
  console.log(policy, id);
  console.table(trace.map(({ command, reply, sender, receiver }, i) => ({
    step: i + 1, command, reply: JSON.stringify(reply),
    status: sender.row.status, token: sender.row.failureToken,
    queues: sender.commits.length, effects: receiver.commits.length,
  })));
  console.dir({ sender, receiver }, { depth: null });
}
JS
```

## 같은 입력 32개에 대한 비교

[모델](model.mjs)의 `schedules()`가 만든 32개 입력을 정책마다 같은 순서로
실행했다. 총 128회, 정책당 437단계, 전체 1,748단계다. 아래 수치는 조건이
한 번이라도 성립한 **경로 수**다. 한 경로가 여러 열에 포함될 수 있다.

| 정책과 재등록 조건 | 잘못된 회차 재등록 | 같은 키 업무 중복 | 최초 결과 복구 | 지문 충돌 | 수동 확인 | 최종 SENT |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A · 이벤트 ID만 대조 | 1 | 12 | 0 | 0 | 0 | 28 |
| B · A + 현재 실패 토큰 대조 | 0 | 12 | 0 | 0 | 0 | 28 |
| C · B + 완료 기록이 보이면 재등록 중단 | 0 | 10 | 1 | 1 | 0 | 26 |
| D · 유효한 승인과 토큰, 수신 업무 키와 최초 지문·결과 보존, 불명 시 보호 근거 확인 | 0 | 0 | 6 | 5 | 2 | 20 |

- P01은 승인한 회차와 실제로 바꾼 회차가 같은지, P02는 실제 실패 회차별 재등록이 최대 1회인지 검사한다. 네 정책 모두 P02를 만족했다. A에서만 **다른 회차의 승인**으로 재등록해 P01을 위반했다.
- P03은 업무 키별 확정이 최대 1회인지, P04는 동일 지문에 최초 결과를 돌려주는지, P05는 다른 지문을 원본 변경 없이 거부하는지 검사한다. 송신 영수증 조회 `replayed`는 수신 결과 복구 `recovered`에서 제외했다.
- A와 B의 중복 12건은 A가 커밋하는 시점 실험 10건과 `lagging-read`, `unprotected`다. C는 조회 전에 완료 기록이 보인 2건만 막았다. D의 수신 결과 복구 6건에는 이미 커밋한 A가 조회에 보이지 않는 `lagging-read`도 포함된다.
- `SENT`는 이 모형의 성공 응답을 송신자가 반영한 상태다. 재등록 전에 결과를 복구하면 송신 행은 그대로 `FAILED/F1`이다. 중복을 확정하고도 `SENT`에 도달할 수 있다.

## 두 DB와 관측값

테넌트 `T`의 이벤트 `E` 하나에 `maxRetries=2`를 적용한다. 워커 A·B와
정책 A·B는 별개다. `R`과 `S`는 재등록 후의 전송이고 `x`, `y`, `z`는 서로 다른 승인이다.

**송신 DB**는 `(tenantId, eventId, failureToken)`별로 실제 재등록 커밋을 센다.
영수증에 승인 시 토큰 `approvedToken`도 남긴다. 정책 차이를 분리하기 위해
모든 정책에서 테넌트, 이벤트, `FAILED`, 미소비 승인, 실행 시 권한 발급 건을 확인한다.
승인 철회나 권한 회수 후 재발급은 과거 승인으로 새 쓰기를 허용하지 않는다.
`apply`의 `applied`는 행을 잠근 준비 단계다. 커밋해야 승인 소비, 영수증 저장,
같은 E의 `PENDING` 전환과 토큰 제거가 함께 확정된다. `retryCount`는 유지된다.
롤백하면 기존 행과 승인이 남는다. 응답 유실 후 같은 승인으로 요청하면 현재
조회 권한을 확인하고 저장된 영수증을 먼저 반환한다.

**수신 DB**는 `(tenantId, actionId, effectType) = (T, order-1, ship)`에 대한
실제 업무 커밋을 센다. 지문은 키에서 제외한다. `same`은 모두 `h1`,
`changed`는 A가 `h0`, 이후 요청이 `h1`인 입력이다. 모든 정책에 완료 기록이
남지만 D만 `keyAvailable=true`일 때 고유 키를 선점한다. 고유 키와 업무 변경, 최초 지문과
결과를 같은 트랜잭션에서 확정하고 재전송 가능 기간 동안 보존한다고 가정한다.
대기자는 선점자가 끝난 뒤 다시 검사한다. 커밋됐다면 동일 지문에 최초 결과를 돌려주고,
다른 지문에는 원본을 보존한 채 충돌을 반환한다. 롤백됐다면 대기자가 업무를 확정할 수 있다.

**관측 경계**는 `trace`의 `reply`, `sender.observed`, `sender.reads`와
실제 `receiver.attempts`, `receiver.commits`를 비교하면 확인할 수 있다.
`send`는 송신 행 획득과 수신 시도 시작을 한 단계로 묶는다. 수신 커밋만으로
송신 상태가 바뀌지 않는다. `report`는 결과 전달, `read`는 그 시점까지 확정된
결과 조회, `miss`는 지연된 빈 조회다. 실행 판단에 A의 미확정 상태나 미래 결과를
주지 않는다. 재등록이 거부돼 실행할 수 없는 후속 명령도 `skipped`로 기록한다.

## 최소 반례

여기서 최소 길이는 **생성한 32개 입력에서 처음 위반한 단계까지의 최단 길이**다.
테스트가 모든 경로의 단계별 스냅샷을 검사한다. 임의의 명령열 전체에 대한 최단성은
주장하지 않는다. 다음 공통 5단계도 길이에 포함한다.

| 단계 | 연산 | 관측과 상태 |
| ---: | --- | --- |
| 1 | `A.send` | A 수신 트랜잭션이 열린다. D에서 키를 선점한다. |
| 2 | `A.timeout` | 송신은 `PENDING`, 횟수 1, A의 결과는 `unknown`이다. A는 계속 열려 있다. |
| 3 | `B.send` | 같은 E를 보낸다. D에서 B는 A의 키를 기다린다. |
| 4 | `B.rollback` | B만 롤백한다. A의 미커밋 업무는 조회에 보이지 않는다. |
| 5 | `B.report` | 송신은 `FAILED/F1`, 횟수 2다. 양쪽 커밋은 각각 0건이다. |

### P03–P05 · 조회 직후의 커밋, 12단계

`same/commit/after-read`에서 A·B·C는 12단계에 중복을 확정한다.

| 단계 | 연산 | 정책 A·B·C | 정책 D |
| ---: | --- | --- | --- |
| 6–7 | `x.approve → x.read` | F1 승인, `unknown` | 동일 |
| 8 | `A.commit` | `h1 → result-A` 확정, 송신은 여전히 F1 | 동일 |
| 9–10 | `x.apply → x.commit` | `applied → queued`, 재등록 1건 | 동일 |
| 11 | `R.send` | 송신 `PROCESSING` | 동일 |
| 12 | `R.commit` | `result-R` 추가, 업무 **2건** | `recovered(result-A)`, 업무 **1건** |
| 13 | `R.report` | `SENT`, 횟수 2 | `SENT`, 횟수 2 |

`changed/commit/after-read`에서는 D가 12단계에 `conflict`를 반환하고
`h0 → result-A`를 유지한다. 실패 응답을 반영하면 `FAILED/F2`, 횟수 3이다.
조회 전에 확정된 `changed/commit/before-read`에서는 C와 D 모두 재등록 없이
`conflict`를 반환해 `FAILED/F1`을 유지한다.

### P01–P02 · 재실패 뒤 늦게 도착한 F1 승인, 17단계

`stale-f1`에서 다음 순서로 서로 다른 승인 두 건을 사용한다.

1. 6–9단계에 `A.rollback → x.approve → x.read → y.approve`로 F1에 x와 y를 승인한다. 완료 조회는 비어 있다.
2. 10–14단계에 `x.apply → x.commit → R.send → R.rollback → R.report`로 x만 소비하고 다시 실패한다. 송신은 `FAILED/F2`, 횟수 3이다.
3. 15–17단계에 `y.read → y.apply → y.commit`을 실행한다. A는 `applied → queued`로 F2를 바꾼다. 최종 `PENDING`, 송신 2건(F1·F2), 업무 0건이다. B·C·D는 `stale → skipped`로 끝나며 `FAILED/F2`, 송신 1건(F1), 업무 0건이다.

별도 검사에서 재실패 대신 추적 중인 실패 행을 수정해도 토큰이 교체된다.
공통 5단계 뒤 `x.approve → x.read → row.edit → x.apply → x.commit`을 실행하면
10단계에 A만 F2를 재등록한다. 이때 실패 횟수는 2로 유지된다.

## P06–P07 · 보류와 정상 진행

P06은 결과가 불명이고 보호 근거가 부족할 때 보류하는지, P07은 안전한 재시도와
새로 승인한 F2가 실제로 진행되는지 검사한다. 아래는 정책 D의 결과다.
커밋 수는 **송신 재등록 / 수신 업무** 순이다.

| 경로 | 공통 실패 이후의 주요 연산과 응답 | 최종 상태와 커밋 수 |
| --- | --- | --- |
| `same/commit/after-queue` | x 승인·빈 조회·재등록 → A 커밋 → R이 `result-A` 복구 → 성공 보고 | `SENT`, 1 / 1 |
| `same/commit/during-send` | x 승인·빈 조회·재등록 → R 대기 → A 커밋 → R이 `result-A` 복구 → 성공 보고 | `SENT`, 1 / 1 |
| `same/rollback/during-send` | 같은 순서에서 A 롤백 → R이 키를 얻어 `result-R` 확정 → 성공 보고 | `SENT`, 1 / 1 |
| `unprotected` | 키 보호 없음 → x 승인·빈 조회 → `manual` → A 지연 커밋. A·B·C는 9단계에 재등록하고 12단계에 중복 확정 | `FAILED/F1`, 0 / 1 |
| `unobserved-rollback` | 키 보호 없음 → A 롤백이 송신자에게 전달되지 않음 → 빈 조회 → `manual` | `FAILED/F1`, 0 / 0 |
| `proven-rollback` | 키 보호 없음 → A 롤백 → `A.confirmRollback`으로 A·B 모두 롤백 확인 → x 재등록 → R 확정 | `SENT`, 1 / 1 |
| `race-commit`, `race-rollback` | x 준비 → y 대기 → x 커밋 시 y는 `stale`, x 롤백 시 y가 재등록 → R 확정 | 각각 `SENT`, 1 / 1 |
| `lost-reply`, `lost-revoked` | `x.loseReply`로 커밋 응답 유실 → 같은 x로 조회 → 권한 유지 시 `replayed` 후 R 확정, 회수 시 `denied`에서 종료 | `SENT`, 1 / 1 또는 `PENDING`, 1 / 0 |
| `revoked`, `reissued` | 승인 철회 또는 권한 회수·재발급 → x 실행 거부 | 각각 `FAILED/F1`, 0 / 0 |
| `fresh-f2` | `stale-f1`의 14단계까지 진행 → x 영수증 조회로 F2 유지 → z가 F2 새 승인·조회·재등록 → S 확정 | `SENT`, 횟수 3, 2 / 1 |

## 검증 범위와 한계

- 시점 실험 20개는 지문 2종 × A의 커밋·롤백 2종 × 시점 5곳이다. `x.approve`, `x.read`, `x.apply`, `x.commit`, `R.send` 각각의 직후에 A를 종료한다. 나머지 12개는 지연 조회, 보호 근거, 경합, 응답 유실, 승인·권한, 재실패에 대한 지정 경로다. 입력은 명령 순서와 `keyAvailable`의 조합이다. 키 대기 중 커밋 시도, 키가 없어도 보이는 확정 증거, 실패 행 수정 검사는 집계에서 제외했다.
- 토큰과 권한 발급 ID는 재사용하지 않는다. 송신 잠금 중에는 검토한 행과 권한이 유지된다. 수신 기록과 롤백 증거는 신뢰할 수 있고 선행 전송 목록은 완전하다. 고유 키 없이 모든 롤백을 확인한 경로에서는 후속 전송이 한 번뿐이다. 추가 중복 배달까지 안전하다는 결론은 낼 수 없다.
- 송신 동작의 기준은 v0.5.0의 [조건부 재시도 계약](../../USAGE.md#conditional-tenant-retry), [토큰 트리거](../../src/sql/enable-failure-tokens.sql), [관리 API](../../src/outbox.admin.service.ts), [워커](../../src/outbox.poller.ts), [기존 E2E](../../tests/e2e/conditional-retry.ts)다. 승인·권한 검사, 송신 영수증, 수신 업무 고유 키와 보존은 호스트가 제공하는 가정이다.
- O01-1은 독립된 두 DB의 동작을 유한 입력으로 모사한다. DB 간 원자적 커밋이나 즉시 일관된 조회를 가정하지 않는다. 실제 PostgreSQL, 패키지 실행, 전송 중단과 재시작, 기록 만료는 후속 단계에서 별도로 검증했다. 외부 부수 효과와 지속 장애에서의 진행은 보장하지 않는다.
