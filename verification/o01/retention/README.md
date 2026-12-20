# O01-7 · Inbox 보존 기간과 지연 커밋

**완료 (2026-12-20)**. 네 정책에 같은 46개 경로를 적용했다. [모델](model.mjs)과
[두 DB 실행기](execute.mjs)의 184회, 1,744단계가 일치했다. 완료 기준은 정리 경계,
자동 재전송과 승인 재시도, 보호 조건 제거 시 반례, 보호 유지 시 정상 진행과 충돌을
모두 재현하고 단계별 불일치가 0건인 것이다. 대조군의 중복은 예상한 위반이다.

## 결과

| 정책 | 실행 | 업무 중복 | SENT | 기존 Inbox가 중복 수락 | 최초 결과 복구 | 충돌 | 수동 확인 |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 46 | 24 | 35 | 11 | 0 | 11 | 0 |
| B | 46 | 24 | 35 | 11 | 0 | 11 | 0 |
| C | 46 | 24 | 34 | 10 | 1 | 11 | 0 |
| D (보호 제거 실험 포함) | 46 | 2 | 13 | 8 | 5 | 13 | 18 |

경로 수로 집계한다. 복구는 운영자가 최초 결과를 읽거나 새 Inbox의 핸들러가
업무 영수증에서 결과를 복구한 경우다. 기존 Inbox의 동일 메시지 판정은 따로 센다.
SENT와 업무 중복은 동시에 발생할 수 있다.

- A는 ID, B는 실패 토큰까지 검사한다. C는 남아 있는 완료 건과 연결된 결과를 조회한다.
  D는 별도 영속 업무 영수증을 쓰고, 안전 근거가 없으면 운영자 재등록을 보류한다.
  입력의 full/key/none은 D의 업무 보호 설정이다. A~C는 별도 업무 키를 사용하지
  않으므로 일부 입력의 관측이 반복된다. 비율은 실제 장애 확률을 뜻하지 않는다.
- D의 full 26건은 중복 0, SENT 11, 최초 결과 복구 5, 충돌 13건이다.
  key 10건은 중복 0, 수동 확인 10건이다. 키만으로 최초 결과나 동일 내용을
  판정할 수 없다. none은 운영자 보류 8건, 자동 재전송에 따른 중복 2건이다.
- **최단 반례** (고정 경로의 첫 위반까지 5단계). `D/h1/auto/delete/none`의
  A.open → A.timeout → A.commit → delete → R.send에서 업무가 0 → 0 → 1 → 1 → 2건이다.
  승인이나 재등록 없이 R.report 후 SENT가 된다. h0도 중복된다. 운영자 검사만으로
  자동 재전송을 막을 수 없다.
- 같은 순서에서 full은 h1이면 result-A를 복구하고 SENT, h0이면 기존 결과를
  유지하고 충돌로 FAILED/F1이다. key만 남긴 경우 새 Inbox는 DEAD로 보류한다.
  `D/h1/afterRead/delete/full`은 빈 조회 후 A가 커밋하고 Inbox가 삭제돼도
  조건부 재등록 한 번, 업무 한 번, 최초 결과 복구 후 SENT다.
- `purgeCompletedPayload`는 페이로드만 지우고 지문과 식별자를 유지한다.
  삭제는 호스트가 COMPLETED 행에 실행한 실험용 SQL이다. 정리 기준을 완료 시각
  바로 전, 동일 밀리초, 1ms 뒤로 바꿨다. 처리 중 정리와 동일 경계에서는
  삭제하지 않는다. 실제 시간 경과나 Inbox의 자동 삭제를 가정하지 않는다.

## 재현

Node.js 24.23.0, npm 11.21.3, PostgreSQL 16.16, Outbox 작업 트리와
Inbox 0.2.0, Prisma 7.10.1을 사용했다. 루트와 실험용 소비자의 의존성은 분리했다.

```sh
node --test
npm ci
(cd verification/o01/consumer && npm ci --ignore-scripts --strict-peer-deps && npm run generate)
(cd verification/o01/retention && shasum -a 256 -c SHA256SUMS)
work=$(mktemp -d)
O01_TRACE_FILE="$work/observed.jsonl" sh verification/o01/postgres/run.sh --retention
cmp verification/o01/retention/expected.jsonl "$work/observed.jsonl"
npm test -- --runInBand
```

송신 클러스터 7721274550541434915, 수신 7721274550826049571.
발행기 184건, 발행 콜백과 보고 각각 474회. [관측 해시](SHA256SUMS)는 기대값과
동일했다. 기본 테스트 26개, Jest 339개, DB 통합 검사 1개가 통과했다.
[freeze.mjs](freeze.mjs)는 최초 기준 생성용이다. 기존 파일을 덮어쓰지 않는다.

## 범위

실제 Outbox 발행기·폴러·관리 API와 Inbox 수락·핸들러·관리 API를 이용한다.
[수신기](../consumer/receiver.mjs)는 핸들러가 쓴 직후 커밋 전에 대기한다.
별도 세션에서 업무 행, 업무 영수증과 Inbox 완료의 트랜잭션 ID를 확인한다.
정리 후에도 업무 횟수는 독립된 배송 이력으로 센다. 전체 입력에서 동일 이벤트를
사용하며 h0은 첫 전달 내용만 바꾼 결함 주입이다. B.fail은 수신 전 전송 실패다.
수동 경로에서 x의 승인 소비와 재등록은 송신 DB에서 함께 커밋한다.
한 테넌트·업무 키의 유한 경로다. 호스트가 구성한 업무 원장, 보존 정책, 승인 처리와
실제 브로커·외부 업무의 효과는 패키지 자체의 보장이 아니다.
