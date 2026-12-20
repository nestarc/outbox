# O01-9 · 정해진 복구 순서에서의 정상 처리 가능성

**완료 (2026-12-20)**. 51개 경로 400단계에서 [참조 모델](../workflow/model.mjs)과
[네 패키지 실행기](../workflow/execute.mjs)가 일치했다. 처리 가능한 30건에서
불필요한 보류 0건, 전체 경로에서 업무 중복 0건이다.

## 판정 기준과 결과

[시나리오와 판정 함수](model.mjs)는 실행 전에 필요한 결과를 분류한다.
전이 함수와 별개로 실제 관측값에 판정을 적용한다. DB 실행기는 정답을 받지 않는다.
전체 단계 일치와 다음 다섯 조건을 모두 요구한다.

| 기대 | 경로 | 실제 | 확인한 조건 |
|---|---|---:|---|
| 배송 | fresh, secondFailure, proven, late | 20/20 | SENT, 정확히 한 번 확정, 실패 회차별 재등록 한 번 |
| 최초 결과 복구 | prior, recheck | 10/10 | FAILED/F1 유지, 재등록 0, 원래 결과 및 업무 1건 |
| 보류 | unknown, unbounded | 10/10 | manual, 재등록 0 |
| 내용 충돌 | changed, lateChanged | 10/10 | 이전 지문과 결과 보존. 뒤늦게 발견한 충돌은 F2, 앞서 발견하면 F1 |
| 권한 거부 | revoked | 1/1 | FORBIDDEN, 재등록과 업무 0건 |

앞 열의 10개 시나리오마다 정상 요청, 같은 키가 처리 중인 요청, 처리 권한 만료 후
재시도, 응답 유실 후 재조회, 승인 권한 회수·재발급 후 재승인을 실행했다.
권한이 복구되지 않는 1건도 추가했다. 시도 중복의 409, 승인 재사용 거부,
지연 커밋 시 업무 키 대조, 캐시된 ID의 재인가를 함께 확인한다.

- **보류 후 진행**. recheck에서 x는 미확정 선행 전송 때문에 보류된다.
  A 커밋 후 같은 요청은 저장된 manual을 돌려준다. 새 승인 z는 남아 있는
  Inbox 완료와 그 업무 기록에서 result-A를 복구한다. reissued에서는 첫 유효 승인이 y다.
- **선행 전송이 모두 실패한 경우**. proven에서는 선행 A·B가 모두 수신 전에
  실패했음을 송신 기록으로 확인하고, 이후 전달을 딱 한 번으로 제한한다.
  업무 키가 없어도 이 조건에서 진행한다. 같은 입력에서 추가 배달을 배제할 수
  없는 unbounded는 보류한다. unknown은 단일 전달 조건이 있어도 선행 A가
  미확정이어서 보류한다. 이 두 조건의 차이는 호스트가 확인해야 한다.
- [음성 대조 검사](model.test.mjs)는 전부 거부, 확정 업무 누락, 불명 상태에서
  강제 재등록으로 관측 기록을 바꿔 판정 함수가 거절하는지 확인한다.

## 재현과 한계

```sh
# 루트에서 Node 24.23.0, npm 11.21.3과 Docker 사용
node --test
npm ci
(cd verification/o01/consumer && npm ci --ignore-scripts --strict-peer-deps && npm run generate)
(cd verification/o01/progress && shasum -a 256 -c SHA256SUMS)
work=$(mktemp -d)
O01_TRACE_FILE="$work/observed.jsonl" sh verification/o01/postgres/run.sh --progress
cmp verification/o01/progress/expected.jsonl "$work/observed.jsonl"
sh verification/o01/postgres/run.sh --workflow
npm test -- --runInBand
```

PostgreSQL 16.16 송신 7721276288978788387, 수신 7721276289575469090.
이벤트 51건, 발행·보고 각각 132회. [관측 해시](SHA256SUMS)가 기대값과 일치했다.
기본 34개, Jest 339개 통과. 공용 코드 변경 후 O01-8의 기존 131단계도 일치했다.

각 경로는 최대 13개 명령이다. 승인 재발급, 후속 호출, 폴러 실행, 수신 트랜잭션
종료를 지정한 순서에 제공했다. 13은 처리 시간이나 임의 이력의 상한이 아니다.
실제 메시지 전달 횟수 보장, 모든 선행 전송의 발견, 공정한 스케줄링,
무한 장애에서의 진행과 개별 업무의 안전한 보존 기간은 이 검사로 보장하지 않는다.
