# O01-3 · 조건부 재등록과 수신 업무 확정의 AnTT 검증

**P01~P07을 명세하고 증명을 검사했다.** 보호 조건을 모두 둔 모형에서
AnTT가 소스 선언 87개와 생성한 경로 등식 4개를 승인했다. 거부된 선언과 미완성 증명은 모두 0개였다.
`antt-core`의 `new` 커널이 코어 항 306개를 다시 검사했다.

실패 토큰 대조만 제거하면 미사용 F1 승인으로 F2가 재등록됐다. 수신 업무
고유 키만 제거하면 A가 조회 뒤에 커밋하는 세 경로에서 R도 같은 업무를
확정했다. 두 결과 모두 [O01-2의 PostgreSQL 관측](../postgres/README.md)과
일치했다.

## 재현

저장소 루트에서 Node.js 22 이상과 `antt`, `antt-core`를 사용한다.
두 실행 파일이 PATH에 있으면 아래 `export`를 생략한다. 이 실행에서는
Actions P08의 로컬 도구를 사용했다.

```sh
export ANTT_BIN_DIR="$PWD/../actions/verification/p08/antt/.tools"
node verification/o01/antt/verify.mjs
```

기본 명령은 [JS 참조 모델](../model.mjs)로 128개 실행 기록을 재구성하고
O01-2에서 저장한 SHA-256과 대조한다. Docker를 실행하지 않는다.
아래 명령은 개발 의존성과 로컬 Docker를 사용해 두 서버에서 새 기록을 얻고,
그 파일을 바이트 단위로 대조한 다음 증명과 반례를 검사한다. 기존 JSONL이
있으면 마지막 명령에 그 경로를 지정해도 된다.

```sh
work=$(mktemp -d)
O01_TRACE_FILE="$work/o01.jsonl" sh verification/o01/postgres/run.sh
node verification/o01/antt/verify.mjs --trace "$work/o01.jsonl"
```

### 도구가 없는 경우

선행 연구와 같은 [AnTT 소스 커밋](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/antt)을
사용한다. Git, Rustup, C 빌드 도구가 있는 환경에서 다음과 같이 준비한다.

```sh
build_dir=$(mktemp -d)
git clone --filter=blob:none --sparse https://github.com/anthropics/rattle.git "$build_dir/rattle"
git -C "$build_dir/rattle" checkout --detach 3237c1496bb7566637d2bacf51c67d8c984d4e56
git -C "$build_dir/rattle" sparse-checkout set antt/crates antt/kernels antt/lib antt/third_party antt/tools/agda2antt
(cd "$build_dir/rattle/antt" && cargo build --release --locked -p antt -p antt-core)
export ANTT_BIN_DIR="$build_dir/rattle/antt/target/release"
node verification/o01/antt/verify.mjs
```

## 상태와 명제

[Lib.antt](src/Lib.antt)의 `step`은 한 테넌트의 이벤트 하나와 수신 업무 키
하나를 고정한다. 송신 행과 수신 원장의 쌍에 사건 하나를 적용해 다음 상태와
응답을 계산한다. `run`은 유한 사건열을 순서대로 적용하고 `replies`는 응답을
모은다. 각 DB의 확정은 독립된 사건이다.

- 송신 행은 `pending g`, `failed g`, `held g t` 중 하나다. `g`는 마지막 발급 순번, `t`는 승인한 순번이다. 새 실패와 추적 중인 실패 행 수정은 순번을 증가시킨다. `pending`에서는 다음 발급을 위해 순번만 기억한다. 실제 UUID의 순서 비교는 필요 없다.
- `request`는 유효한 미소비 승인으로 실행하는 요청이다. `applied`는 송신 잠금을 얻은 상태다. `finish`만 실제 회차의 `queued g`를 발생시킨다. `abort`는 원래 실패로 돌아간다. 잠금 중에도 수신 업무는 확정될 수 있다.
- `missing on`은 결과 불명과 안전한 재전송 근거, `missing off`는 결과 불명과 근거 부족을 뜻한다. `allBack`은 모든 선행 시도의 롤백 증거다. `seen`은 조회한 지문·결과와 요청 지문을 담는다. 송신 판단에는 조회 시점의 관측만 전달한다.
- 수신 원장은 `empty` 또는 `saved f r`이다. `deliver`는 잠금 대기가 끝난 뒤의 직렬화된 확정 시도다. 새 업무는 `wrote r`을 발생시킨다. 고유 키를 제거해도 최초 기록은 유지하므로 중복 여부는 실제 쓰기 응답으로 판정한다.

| 성질 | 검사한 명제와 증명 범위 |
| --- | --- |
| P01 · 실패 회차 일치 | `p01_stale`은 불일치 요청이 실패 행을 그대로 두고 거부됨을 보인다. `p01_locked`는 임의의 유한 이력에 대해 잠금 상태의 두 회차가 같음을 귀납적으로 보인다. `p01_commit`은 모든 재등록 커밋이 해당 회차를 승인한 잠금에서 출발함을 보인다. |
| P02 · 회차별 최대 한 번 | `p02_once`는 임의의 접두 이력에서 회차 g가 재등록되면 임의의 후속 이력에서 재등록되는 모든 회차가 g보다 큼을 보인다. 새 실패의 재승인은 허용한다. |
| P03 · 업무 키별 최대 한 번 | `p03_saved`는 모든 후속 이력이 최초 지문·결과를 보존하고 새 업무를 확정하지 않음을 보인다. `p03_once`는 어느 상태에서든 한 번 쓰기가 발생하면 임의의 후속 이력에서 추가 쓰기가 없음을 보인다. |
| P04 · 최초 결과 복구 | `p04_recover`는 임의의 후속 이력 뒤 같은 지문으로 다시 요청하면 새 후보 결과와 관계없이 최초 결과를 반환함을 보인다. |
| P05 · 지문 충돌 | `p05_conflict`는 다른 지문에 충돌을 반환하고 원본을 보존함을 보인다. `confirmed_read`는 확정 기록을 조회한 송신자가 지문에 따라 복구 또는 충돌을 반환하고 재등록하지 않음을 보인다. |
| P06 · 수동 확인 | `p06_manual`은 회차가 일치해도 결과와 보호 근거가 모두 없으면 실제 수신 원장이 어떤 상태이든 양쪽 상태를 유지하고 보류함을 보인다. |
| P07 · 정상 진행 | `p07_protected`와 `p07_rollback`은 각 근거가 충분하면 준비와 커밋이 성공함을, `p07_first`는 빈 원장에 최초 업무가 실제 확정됨을 보인다. `p07_fresh_f2`는 F1 재등록 뒤 수신 롤백·F2 발급·과거 영수증 조회·F2 재승인·업무 확정까지의 구체적 실행이다. |

## 보호 조건 제거와 PostgreSQL 반례

[검사기](verify.mjs)는 임시 프로젝트에서 `antt check --no-cache src`를 실행한다.
승인된 소스는 `antt print --no-cache src/Lib.antt`로 출력하고 모든 지정 명제를
`antt-core --show`로 다시 검사한다. Linux에서는 `--kernel both`, 이번 macOS
실행에서는 `--kernel new`를 사용했다. 추가 공리, 네이티브 확장, 미완성 증명
허용 옵션은 사용하지 않았다.

[관측 기록 대조 코드](evidence.mjs)는 입력 순서와 영수증, 수신 커밋 주체,
대기 여부를 확인한 뒤 선택한 DB 응답을 등식의 우변으로 변환한다. 좌변은
AnTT가 직접 계산한다. 첫 검사에서는 보호 조건만 하나씩 끄고 원래 증명과
등식을 유지한다. 지정한 이름에서 발생한 `TypeMismatch`와 그 의존 선언의
수만 허용한다. 두 번째 검사에서는 같은 변경을 유지한 전이 정의에 실제 위반
결과를 붙여 등식 네 개를 다시 검사한다. 관련 없는 경로의 기대값은 유지한다.

| 검사 | 승인 | 직접 타입 오류 | 의존성으로 미검사 | 미완성 | 코어 재검사 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 보호 조건 유지 | 91 | 0 | 0 | 0 | 306항 |
| `tokenCheck = off`에서 기존 증명과 등식 | 84 | 3 | 4 | 0 | 거부됨 |
| 같은 전이로 F2 오재등록 확인 | 36 | 0 | 0 | 0 | 155항 |
| `keyGate = off`에서 기존 증명과 등식 | 82 | 6 | 3 | 0 | 거부됨 |
| 같은 전이로 업무 중복 확인 | 36 | 0 | 0 | 0 | 155항 |

**실패 토큰 대조 제거** — `stale-f1`의 x와 y는 서로 다른 F1 승인이다.
x의 재등록 뒤 R이 롤백해 F2가 발급된다. 16~17단계에서 B·D는 y에
`stale → skipped`를 반환하고 F2를 유지한다. A는 `applied → queued F2`로
바꾼다. AnTT의 `db_stale`은 실행하지 않은 커밋을 `idle`로 나타낸다.
검사를 끄면 `p01_stale`, `valid_sender`, `db_stale`이 직접 거부된다.
실제 F1·F2의 재등록 수는 각각 1회이므로 P02는 여전히 성립한다.

**수신 업무 고유 키 제거** — `same/commit/after-read`, `after-queue`,
`during-send`에서 A는 조회 직후, 재등록 직후, R 처리 중에 각각 커밋한다.
D는 12단계에 `recovered(result-A)`를 반환한다. C는 `result-R`을 추가해
두 건을 확정한다. AnTT에서도 `wrote one → recovered one`이
`wrote one → wrote two`로 바뀐다. 직접 거부된 선언은 `p03_saved`,
`read_saved`, `late_while_locked`, `db_after_read`, `db_after_queue`,
`db_during_send`다. 이 변형은 재전송이 허용된 상황에서 수신 제약만 제거한다.
송신자가 보호 근거 부족을 인지한 `missing off`는 계속 보류한다.

## 실행 기록과 한계

기준은 O01-2 커밋 `af2e3ed`다. macOS arm64, Node.js 24.11.1, PostgreSQL
16.16에서 새 컨테이너 두 개로 128회·1,748단계를 재실행했다. 기존 관측 해시와
일치했으며 이 JSONL을 `--trace`에 전달했다. O01-1 테스트 15개와 기존 단위
테스트 339개도 통과했다. [results.json](results.json)에 지정 명제 13개,
구체적 사례 3개, 경로 등식 4개와 각 검사 결과, 두 도구·소스·코어·관측 기록의
SHA-256을 저장했다.

| 대상 | SHA-256 |
| --- | --- |
| O01-2 전체 JSONL | `4056733396061a727f3d3fb2a7071d5d827608f873864cccc4bb4fdd23a480fe` |
| 보호 조건 유지, 경로 등식 포함 코어 | `18eff1ed82519c3a06ebedd1883941573652b8ef80500435570357d0baf1f90e` |
| 이 환경에서 생성한 `results.json` | `34c5c392e1361547bd1ac07558835ce5dd8f6ae91c0f99a4a9be5cacf506fd8c` |

- 임의 길이의 유한 이력에 대한 귀납 증명은 위 추상 전이에 적용된다. PostgreSQL과 JS는 128개 실행의 모든 단계를 대조했다. AnTT는 선택한 네 경로의 주요 응답을 DB 기록과 대조했다. 대기 시작을 생략하므로 재등록 직후와 재전송 중의 두 경로는 같은 직렬화 순서로 축약된다. 네 경로에서 서로 다른 사건열은 세 개다.
- 승인 유효성, 권한 발급 건 확인, 소비한 승인에 대한 영수증 조회 권한, 조회 결과와 전체 롤백 증거의 진실성은 입력 가정이다. 승인 소비와 영수증의 원자적 기록, 토큰 비재사용, 잠금에 의한 직렬화, 고유 키와 업무의 원자적 확정 및 재전송 기간 내 최초 결과 보존을 가정한다.
- P03~P05의 임의 이력 보장은 고유 키가 유지되는 수신 전이에 적용된다. 모든 롤백을 확인한 뒤 키 없이 한 번 진행한 사례로 이후 중복 배달의 안전성을 보장할 수 없다. P07은 지정한 연산이 실행될 때의 진행을 보인다. 영구 장애에서의 진행, 외부 효과, 기록 만료, TypeScript·SQL 전체와의 동치는 검증하지 않았다.
