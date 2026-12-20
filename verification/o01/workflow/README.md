# O01-8 · 두 PostgreSQL 서버에서 네 패키지 연동

**완료 (2026-12-20)**. 정책 D의 승인·재등록과 별도 서버의 수신 업무를 연결했다.
[18개 경로](inputs.jsonl)의 131단계가 [모델](model.mjs)과 모두 일치했다.
완료 기준은 각 실패 회차에 재등록 최대 1건, 업무 키당 확정 최대 1건,
권한·시도·승인 검증 실패 시 신규 쓰기 0건, 정상 재승인 성공과 결과 복구다.

## 확인한 경계

- 송신은 Outbox 작업 트리의 발행기·폴러·관리 API와 배포된 Actions 0.2.0,
  Idempotency 1.2.0을 사용한다. [실행기](execute.mjs)는 실제 이벤트 ID를 넘긴다.
  [승인 처리](../consumer/approvals.mjs)는 실패 토큰을 미리보기 버전에 묶고
  권한 행을 잠근 뒤 bindApproval로 발급 건을 대조한다. 실행 요청마다 새 핸들러로
  미리보기를 재검사하고 그 토큰으로 retryIfUnchanged를 호출한다.
- [전송 처리](../consumer/transport.mjs)는 Nest 실행 문맥에서 실제 인터셉터로
  발급받은 처리 권한을 Actions 트랜잭션의 withLeaseInTransaction으로 검사한다.
  재등록, 호스트 영수증, 승인 소비, 실행 감사 이벤트가 함께 확정되는지 검사한다.
  SQL 저장점의 하위 트랜잭션 ID와 상위 ID를 구분한다. HTTP 캐시에는 승인 ID만
  저장하고 매번 Actions.get으로 현재 조회 권한을 확인한다.
- [수신](../consumer/receiver.mjs)은 Inbox 0.2.0과 Prisma 7.10.1을 사용한다.
  O01-7의 커밋 장벽을 재사용한다. 실제 업무 기록은 Inbox 행과 별개로 센다.
  DB 간 원자적 커밋을 가정하지 않는다. 운영자에게 보인 결과와 두 DB의 상태를 분리한다.

## 결과

| 경로 | 관측 |
|---|---|
| normal, race, conflicting-key | 정상 실행. 살아 있는 요청의 같은 키 중복은 409, 다른 actionId는 422. 승인 두 건이어도 해당 경로의 재등록은 한 건 |
| replay, revoked-replay, revoked-execution | 응답 유실 뒤 저장된 ID로 조회. 권한 회수 시 캐시된 결과 조회와 신규 실행 모두 거부 |
| reissued | 재발급 후 과거 승인은 STALE_PLAN. 새 승인은 진행 |
| rollback, expired-lease | 실행 감사 이벤트 저장 실패 또는 처리 권한 만료 시 F1과 승인 유지. 새 처리 시도 성공 |
| stale-and-fresh | F1 재등록 후 재실패. 다른 F1 승인은 거부, 첫 요청의 캐시 재생은 F2 유지, F2 재승인으로 SENT |
| cache-expiry | 캐시 만료 후 같은 Actions 실행 결과를 복구. 재등록 총 한 건 |
| unprotected | 수신 커밋이 보이지 않고 보호 근거가 없을 때 운영자 보류. 이후 A만 커밋 |
| early 2건 | A 커밋과 Inbox 삭제 후 업무 원장에서 최초 결과를 복구하거나 지문 충돌 확인. 재등록 0건 |
| late 4건 | 재등록 후 지연 커밋. 페이로드 정리 시 동일 입력 중복 판정, 영수증 삭제 시 최초 결과 복구. 변경 입력은 모두 충돌 |

PostgreSQL 16.16 송신 7721275619983134755, 수신 7721275620511133731.
발행기 18건, 발행·보고 각각 51회, 업무 중복 0건. 최초 실행에서 검사기가
캐시를 순수 JSON으로 해석해 중단됐다. 버전 접두사와 승인 ID만 담긴 실제
저장 형식을 검사하도록 수정한 뒤 입력과 기대값 그대로 재실행했다.
기본 30개, Jest 339개, DB 검사 1개 통과.

## 재현

```sh
# Node 24.23.0, npm 11.21.3, Docker
node --test
npm ci
(cd verification/o01/consumer && npm ci --ignore-scripts --strict-peer-deps && npm run generate)
(cd verification/o01/workflow && shasum -a 256 -c SHA256SUMS)
work=$(mktemp -d)
O01_TRACE_FILE="$work/observed.jsonl" sh verification/o01/postgres/run.sh --workflow
cmp verification/o01/workflow/expected.jsonl "$work/observed.jsonl"
npm test -- --runInBand
```

[고정 절차](../pinned.mjs)는 [최초 생성](freeze.mjs)과 읽기 검사를 구분한다.
실행기에는 입력만 전달한다. cached는 만료 후 아직 교체되지 않은 행도 포함한
COMPLETED 행 수다. 실제 캐시 적중 여부는 인터셉터의 핸들러 호출로 구분한다.
송신 응답 유실은 완료된 응답을 버리고, 만료는 실험용 행의 시각을 앞당긴다.
실제 HTTP 네트워크, 브로커, RLS 역할 분리, 여러 테넌트, DB 복구·영구 장애는
검증 범위 밖이다. 수신 지문·보존과 재승인 결정은 호스트 정책이다.
