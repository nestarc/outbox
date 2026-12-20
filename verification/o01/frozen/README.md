# O01-4~6 · 고정한 경로로 실제 Outbox 재현

**정책별 151개 경로, 총 604회 실행의 13,552단계에서 불일치 0건.**
송신과 수신을 별도 PostgreSQL 컨테이너에서 실행했다. 완료 기록을 먼저
조회하는 정책 C에서도 39개 경로에서 업무가 중복됐다. 수신 업무 고유 키와
최초 지문·결과를 보존하고 근거가 부족하면 보류하는 D에서는 중복이 없었다.

2026-12-20부터 새 검증에 Rattle과 AnTT를 적용하지 않는다.
[O01-3 증명](../antt/README.md), [Rattle 실험](../rattle/README.md), 원래의
경로 생성기와 실험 기록을 보존했다. 이 문서의 명령은 두 도구를 실행하거나
그 소스를 읽지 않는다. 새 시나리오는 이 기준 파일을 바꾸지 않고 별도로 추가한다.

## 재현 명령

저장소 루트에서 Node.js 22 이상을 사용한다. 기본 명령은 Node 내장 모듈로
모델과 고정 파일을 검사한다. 과거 증명용 `*.historical.mjs`와 PostgreSQL용
`*.integration.mjs`는 자동으로 실행되지 않는다.

```sh
(cd verification/o01/frozen && shasum -a 256 -c SHA256SUMS)
node --test
```

Node.js 22.24.0과 24.23.0에서 `npm ci` 전에 기본 테스트 22개가 모두 통과했다.
기존 작업본에 예전 Prisma 생성물인 `test/e2e/generated/`가 남아 있으면
Node가 그 파일도 테스트로 찾을 수 있다. 이 경우 해당 생성물만 저장소 밖으로
옮긴다. 현재 `npm run prisma:generate`는 `tests/e2e/generated/`에 쓴다.

DB 실험과 Jest 패키지 테스트는 개발 의존성(`npm ci`)이 필요하다.
DB 실험에는 Linux 컨테이너를 실행할 수 있는 Docker도 필요하다.

```sh
sh verification/o01/postgres/run.sh --frozen
npm test -- --runInBand
```

`shasum`이 없는 환경에서는 `sha256sum -c SHA256SUMS`를 쓸 수 있다.
[실행 스크립트](../postgres/run.sh)는 임의 암호, 루프백 포트와 임시 데이터
디렉터리로 `postgres:16-alpine` 두 개를 생성한다. 같은 두 서버에서
`o01_paths`, `o01_rounds`, `o01_crash` 스키마를 순서대로 생성해 실험을 격리한다.
각 단계에서 두 클러스터의 식별자가 다른지, DB와 스키마가 맞는지 검사한다.
기존 `DATABASE_URL`은 사용하지 않으며 종료 시 두 컨테이너를 정리한다.
한 단계만 재현하려면 `--frozen` 대신 `--paths`, `--rounds`, `--crash` 중 하나를 쓴다.

### 관측 기록까지 저장하고 비교하기

```sh
set -e
work=$(mktemp -d)
O01_OUTPUT_DIR="$work" sh verification/o01/postgres/run.sh --frozen
for stage in paths rounds crash; do
  pinned="verification/o01/frozen/$stage"
  cmp "$pinned/expected.jsonl" "$work/$stage/observed.jsonl"
  cmp "$pinned/results.json" "$work/$stage/results.json"
  shasum -a 256 "$work/$stage/observed.jsonl" "$work/$stage/full.jsonl"
done
```

새 출력 디렉터리를 사용한다. 기존 단계 디렉터리나 파일을 덮어쓰지 않는다.
`observed.jsonl`은 고정 기대값과 같은 필드의 관측값이고, `full.jsonl`은
시도별 상태·승인 소비·권한 등 호스트의 전체 상태까지 포함한다.
`results.json`은 이번 실행에서 측정한 호출 수·정책별 집계·해시를 담는다.
단일 단계의 `O01_TRACE_FILE`, `O01_FULL_TRACE_FILE`, `O01_RESULTS_FILE`은
`--frozen`과 함께 사용하지 않는다.

## 고정 기준과 대조 절차

기준 커밋은 O01-6 `f64f84c`다. 기존 실험에서 AnTT로 생성해 따로 저장한
`inputs.jsonl`과 `expected.jsonl` 원본 여섯 개를 그대로 가져왔다.
이번 DB 관측값이나 JS 시뮬레이션으로 기대값을 만들지 않았다.

| 단계 | 고정 입력 | 고정 기대값 | 기준 커밋 기록 | 이번 실행 기록 |
| --- | --- | --- | --- | --- |
| [O01-4](../paths/README.md) | [216행](paths/inputs.jsonl) | [3,332단계](paths/expected.jsonl) | [기준](../paths/results.json) | [결과](paths/results.json) |
| [O01-5](../rounds/README.md) | [176행](rounds/inputs.jsonl) | [6,856단계](rounds/expected.jsonl) | [기준](../rounds/results.json) | [결과](rounds/results.json) |
| [O01-6](../crash/README.md) | [212행](crash/inputs.jsonl) | [3,364단계](crash/expected.jsonl) | [기준](../crash/results.json) | [결과](crash/results.json) |

1. [로더](load.mjs)는 [SHA256SUMS](SHA256SUMS) 여섯 항목을 기준 커밋의 단계별
   결과 파일과 대조한 뒤 해당 JSONL의 원시 바이트 해시를 검사한다. UTF-8로
   한 줄에 정책 하나의 경로 하나를 저장하며 객체 키를 재귀적으로 정렬하고
   마지막 줄에도 LF를 붙인다. 파일이 없거나 다르면 자동 생성 없이 실패한다.
2. 단계별 JS 열거기로 명령열과 경로 ID를 확인한다. 정책 A~D의 순서와 경로,
   키 가용성, 기대값의 명령 순서와 총 단계 수를 검사한다. 같은 명령열에
   `keyAvailable`이 다른 경로를 구분하며 O01-6만 `includeLease: true`를 쓴다.
3. [DB 실행기](../paths/execute.mjs)에는 입력과 실행 설정만 전달한다.
   [실제 워커](../paths/worker.mjs)는 `OutboxEmitter.emit`과 `OutboxPoller.poll`을
   사용한다. [송신](../postgres/sender.mjs)은 실제 마이그레이션과 관리자 API를,
   [수신](../postgres/receiver.mjs)은 실험용 업무 원장과 조건부 고유 제약을 사용한다.
   명시적으로 커밋과 롤백을 제어하고 별도 연결에서 커밋된 행을 읽는다.
   잠금 대기는 `pg_blocking_pids`로 확인한다.
4. [단계별 대조](../paths/check.mjs)는 명령·응답, 송신 행·재시도 횟수·실패 토큰,
   승인·재등록, 양쪽 커밋, 최초 결과와 O01-6의 리스를 고정 기대값과 비교한다.
   전체 상태는 [JS 모델](../model.mjs)과 별도로 대조한다. UUID는 실제 SQL에서
   대조한 뒤 표시에만 정규화한다. 첫 차이에 정책·경로·단계·명령열을 출력한다.
   관측값과 전체 상태의 해시, 실제 호출 수, 정책별 집계도 기존 기록과 비교한다.

## 실행 결과

2026-12-20, macOS arm64, Node.js 24.11.1, pg 8.20.0, PostgreSQL 16.16.
Docker 이미지 ID는 `sha256:f377d590e5474681d4d7838635031a2b50647923b7abfa803ce9b5ff35d5c663`이다.
두 번 모두 `ANTT_BIN_DIR`, `RATTLE_ROOT`를 해제했고 PATH에 `antt`, `antt-core`,
`rattle`이 없었다. 두 번째는 같은 제품 소스와 Node 의존성을 사용하되 검증
폴더에서 `antt/`, `rattle/`, `*.antt`, 생성기와 MIR 대조기를 제외한 별도
사본으로 실행했다. 세 실험 모두 두 실행의 관측값, 전체 상태와 결과 JSON이
각각 바이트 단위로 일치했다. 아래 집계는 한 번의 실행 기준이다.

| 실행 환경 | 송신 클러스터 | 수신 클러스터 |
| --- | --- | --- |
| 작업 트리 | `7721247899121819683` | `7721247899341193251` |
| 별도 사본 | `7721248861751758883` | `7721248862282977315` |

| 단계 | 정책당 경로 | 실행 | 단계 | 업무 중복 A / B / C / D | 관측 불일치 |
| --- | ---: | ---: | ---: | --- | ---: |
| O01-4 지연 커밋·운영자 경합 | 54 | 216 | 3,332 | 12 / 12 / 10 / 0 | 0 |
| O01-5 세 운영자·반복 실패 | 44 | 176 | 6,856 | 6 / 6 / 6 / 0 | 0 |
| O01-6 강제 종료·응답 유실 | 53 | 212 | 3,364 | 29 / 29 / 23 / 0 | 0 |
| 합계 | 151 | 604 | 13,552 | 47 / 47 / 39 / 0 | 0 |

- 이벤트 ID로만 재등록하는 A는 9개 경로에서 다른 실패 회차를 변경했다.
  실패 토큰을 대조한 B·C·D에서 이 오류는 0건이었다. D는 최초 결과를 27개
  경로에서 복구하고 지문 충돌 17개를 감지했으며 근거가 부족한 5개를 보류했다.
- 이벤트 604건, 발행 콜백 2,023회와 결과 보고 1,983회를 확인했다. O01-6은
  테스트가 만든 폴러를 44회 강제 종료하고 재시작했다. 발행 도중 중단한
  40건은 리스를 만료시킨 뒤 다시 획득했다. 전용 DB 세션 종료는 송신 36회,
  수신 80회였다. 세션 유지 상태의 응답 유실은 송신 24회, 수신 44회였다.
- [고정 파일 테스트](replay.test.mjs) 7개와 참조 모델 테스트 15개, 실제 DB
  실험 3개, Outbox 단위 테스트 339개가 통과했다. 해시 변경, 누락·중복,
  잘못된 정책·키·명령 연결, 최종 상태가 같은 중간 응답 오류도 검출했다.
  별도로 `sh verification/o01/postgres/run.sh`를 실행해 O01-2의 128회·1,748단계와
  O01-4에 포함된 같은 경로의 전체 상태 해시가 일치함을 확인했다.

## 검증 범위

한 테넌트·이벤트·업무 키, 배치 크기 1, 재시도 한도 2와 고정 지연 0으로
정해진 유한 명령열을 실행했다. 승인·권한·영수증과 수신 원장은 실험용
호스트 코드다. 처리 토큰 비재사용, 원자적인 영수증 기록, 재전송 기간 동안의
수신 키와 결과 보존을 가정한다. 응답 유실은 커밋 후 호출자에게 결과를
전달하지 않는 방식으로, 리스 만료는 해당 행의 만료 시각을 바꿔 재현했다.

이 검사는 새로운 경로 탐색이나 기존 증명의 재검사를 수행하지 않는다.
모든 TypeScript·SQL 실행의 동치, DB 서버 자체의 중단과 WAL 복구, 실제
브로커·네트워크 장애, 하트비트 경합, 영수증 만료, 외부 효과의 정확히 한 번
실행이나 무한 장애에서의 진행은 보장하지 않는다.
