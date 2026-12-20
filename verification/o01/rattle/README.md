# O01 · Rattle 순수 전이와 AnTT 명세 대조

**참조 프런트엔드가 생성한 MIR에 대해 한 단계와 임의의 유한 이력의 대응을
AnTT로 검사했다. 공식 Rattle 컴파일러의 전체 검증 빌드는 미완료다.**
[O01-4](../paths/README.md) 커밋 `3bd36bb`의 입력으로 실제 Outbox를 다시
실행했다. 정책별 54개 경로, 총 216회·3,332단계에서 참조 MIR, AnTT, JS 모델,
두 PostgreSQL 서버의 관측값이 모두 일치했다.

| 검사 | 결과 |
| --- | --- |
| Rattle 소스 → 공식 참조 프런트엔드 → MIR | 원본과 토큰 대조 제거 변형의 함수 3개씩 변환 |
| 이 실험의 AnTT 해석기와 명세 | 지정 명제 26개, 전체 선언 174개 승인, 거부·미완성 0개, 코어 항 537개 재검사 |
| 실패 토큰 검사 제거 | `sender_contract`만 직접 거부, 잘못된 준비·커밋의 두 등식 승인 |
| 실제 DB 재실행 | 3,332단계 일치, 경로 누락·중복 0개 |
| 공식 Bazel 라이브러리 검증 | [사전 점검](build-preflight.txt) 종료 코드 2, Bazel 미실행 |

## 재현

아래 명령은 보관한 실험을 명시적으로 실행할 때 사용한다.
현재 [고정 경로 재현](../frozen/README.md)과 기본 `node --test`는 이 도구들을 실행하지 않는다.

저장소 루트에서 Node.js 22 이상, 개발 의존성(`npm ci`), 로컬 Docker와
[O01-3의 AnTT 도구](../antt/README.md#도구가-없는-경우)를 사용한다.
`RATTLE_ROOT`는 다운로드한 저장소 안에서 `bootstrap.sh`가 있는 디렉터리다.
두 도구가 PATH에 있으면 `ANTT_BIN_DIR`을 생략할 수 있다.

```sh
work=$(mktemp -d)
rev=3237c1496bb7566637d2bacf51c67d8c984d4e56
curl -fsSL "https://codeload.github.com/anthropics/rattle/tar.gz/$rev" -o "$work/rattle.tar.gz"
tar -xzf "$work/rattle.tar.gz" -C "$work"
export RATTLE_ROOT="$work/rattle-$rev/rattle"
export ANTT_BIN_DIR="$PWD/../actions/verification/p08/antt/.tools"

O01_TRACE_FILE="$work/outbox.jsonl" O01_RESULTS_FILE="$work/outbox.json" \
  sh verification/o01/postgres/run.sh --paths
mkdir "$work/proofs"
O01_PROOF_DIR="$work/proofs" O01_MIR_TRACE_FILE="$work/mir.jsonl" \
  node verification/o01/rattle/verify.mjs --trace "$work/outbox.jsonl" > "$work/results.json"
cmp "$work/outbox.jsonl" "$work/mir.jsonl"
cat "$work/results.json"
```

`--trace`를 생략하면 참조 MIR·AnTT·JS 세 가지를 대조한다. DB 해시는
출력하지 않는다. 출력 파일에는 새 경로를 사용한다. `O01_PROOF_DIR`에는
양쪽 MIR, 코어 항, 정규화한 실행표, 검사기 출력, 변형의 거부 로그를 남긴다.
저장한 코어만 재검사할 때는 다음 명령을 쓴다.

```sh
"$ANTT_BIN_DIR/antt-core" --kernel new --allow-native-ext nat,char,string \
  --step-limit 1500000000 "$work/proofs/original.core.antt"
"$ANTT_BIN_DIR/antt-core" --kernel new --allow-native-ext nat,char,string \
  --step-limit 1500000000 "$work/proofs/withoutToken.core.antt"
```

회귀 검사에서 Rattle 실험 테스트 2개, 기존 모델·경로 테스트 16개와 패키지
단위 테스트 339개가 통과했다. 테스트는 계약에 거부 사례를 배제하는 전제
추가, 인자 순서 변경, 중간 단계 변조, 기록 누락·중복도 검출한다.

```sh
node --test verification/o01/rattle/verify.historical.mjs
node --test verification/o01/model.test.mjs verification/o01/paths/generate.historical.mjs
npm test -- --runInBand
```

## 무엇을 증명했나

[구현](src/lib.rt)은 부작용 없는 `#[total]` 함수 세 개로 나눴다.
테넌트·이벤트·토큰·지문은 식별자의 동등성 및 존재 여부로 입력한다.
결과는 원본 식별자와 결과 값을 그대로 재사용하는 상태 변경과 응답의 쌍을
`u8` 태그로 표현한다. ID를 작은 정수로 자르지 않는다. 세 함수의
`ensures`가 [태그 명세](specs/Lib.antt)를 참조한다. 별도 `requires`는 없다.

| 함수 | 검사하는 입력과 결정 |
| --- | --- |
| `authorize` | 테넌트·이벤트·현재 접근권한 확인 후 소비한 승인에는 영수증 조회만 허용한다. 신규 요청에는 권한 발급 건과 승인 회수 여부도 확인한다. |
| `sender_step` | 실패 발급, 대기, 승인 거부·재조회, 토큰 누락·교체, 최초 결과 복구, 충돌, 수동 확인, 준비, 커밋, 롤백을 구분한다. 조회 시점의 증거만 받는다. |
| `receiver_step` | 수신 롤백, 최초 업무 확정, 같은 지문의 최초 결과 복구, 다른 지문의 충돌과 키 제약을 해제한 대조군의 중복 쓰기를 구분한다. |

1. [참조 변환기](reference.mjs)는 [고정한 공식 프런트엔드](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/reference/README.md)의 `compile_crate`에 소스 바이트를 전달한다. 빈 `core`로 첫 크레이트 번호를 예약한다. 세 함수는 라이브러리 기호를 쓰지 않는다. 이 경로는 구문·이름·타입과 레이아웃을 검사하고 MIR을 생성한다. 참조 프런트엔드는 계약을 지우므로 [연결 코드](mir.mjs)가 인자, 반환형, 계약 문구를 별도로 검사한다.
2. [해석기](refinement/Mir.antt)가 실제 `RattleLanguage.Syntax.Body`에서 지역 변수, 별칭 없는 불리언 스택 슬롯, 바이트 상수, 대입, 분기, 블록 탈출과 반환을 계산한다. 지원하지 않는 명령을 만나면 유효 태그 밖의 값 256으로 처리한다. [계약 증명](refinement/Contracts.antt)은 각 분기가 읽는 입력을 경우별로 나누고 나머지는 임의로 두어 모든 불리언 조합에 대한 등식을 보인다.
3. [상태 대응](refinement/Step.antt)은 임의의 자연수로 나타낸 토큰·지문·결과를 사용한다. 보호 조건을 적용한 송신과 수신에서 태그를 해석한 다음 상태와 응답이 모두 [O01-3의 `step`](../antt/src/Lib.antt)과 일치한다. [원자적 전이](refinement/Atomic.antt)에서는 준비 중 관찰자가 원래 실패를 보고, 커밋 시에만 `PENDING` 복귀·토큰 제거·재시도 횟수 보존·승인 소비와 영수증 저장이 함께 일어남을 보인다. 롤백과 커밋 응답 유실 후 권한 재확인도 포함한다.
4. [이력 증명](refinement/History.antt)은 초기 상태의 대응과 한 단계 등식으로 최종 상태와 응답열의 대응을 귀납적으로 보인다. P02와 P03을 옮겨 각 재등록 뒤에는 더 새로운 회차만 재등록되고, 최초 업무 확정 뒤에는 같은 키에 추가 쓰기가 없음을 보였다. 정상 F2 재승인 후 진행도 검사했다. 이 이력의 사건은 권한을 판정한 송신 요청과 직렬화한 수신 사건이다. 승인·관찰·잠금 순서를 만들어 내는 호스트 전체는 귀납 증명 범위 밖이다.

[검사기](prove.mjs)는 새 임시 프로젝트에 원본 O01-3 소스와 위 명세·MIR·증명을
합친다. `antt check --no-cache`와 `antt print --standalone --no-cache` 후
코어 검사기가 내장한 `Prim` 중복 선언만 제외하고 `antt-core`로 재검사한다.
이 환경에서는 같은 `new` 커널을 사용했다. `nat`, `char`, `string` 네이티브
확장을 허용했다. 추가 공리, 미완성 증명 허용, 증명 생략 옵션은 사용하지 않았다.

## 실행 대조와 반례

[실행표](refinement/Tables.antt)는 `antt nf`로 생성한 MIR의 반환값을
인자 순서대로 열거한다. 각각 64·4,096·16개로 총 4,176개다. [실행 어댑터](replay.mjs)는
O01-4 명령열과 정책·키 설정만 받아 이 표를 조회하고 반환한 변경을 적용한다.
승인 판정 428회, 송신 전이 976회, 수신 전이 634회였다. DB 결과와 기대값은
[사후 비교](compare.mjs)에서만 읽는다. 정책과 경로 ID, 단계별 응답, 송신 상태,
토큰·승인·준비 상태, 양쪽 커밋 목록과 수신 최초 결과를 모두 대조한다.

| 정책 | 일치 단계 | 잘못된 회차 재등록 | 업무 중복 | 복구 | 충돌 | 보류 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 833 | 1 | 12 | 0 | 0 | 0 |
| B | 833 | 0 | 12 | 0 | 0 | 0 |
| C | 833 | 0 | 10 | 1 | 1 | 0 |
| D | 833 | 0 | 0 | 6 | 5 | 2 |

단계 외에는 해당 경로 수다. A는 토큰 변경을 무시하고, A·B는 조회 결과를
무시한다. C는 빈 조회로 재전송을 허용한다. D는 키가 없으면 모든 선행
시도의 롤백 증거를 요구한다. 실제 DB에서는 O01-4의 발행기·폴러·관리 API를
사용해 216건을 생성하고 발행과 결과 보고를 각각 634회 확인했다.
`same/commit/during-send`에서 C는 A와 R이 모두 확정됐고 D는 R이 A를
기다린 뒤 `result-A`를 복구했다.

**토큰 검사 제거**는 `src/lib.rt`의 임시 복사본에서
`else if token_changed { 7 }`만 삭제한다. [계약 오류](rejection.txt)는
`sender_contract`의 `TypeMismatch` 1건이다. 송신 함수의 입력 8개에서 반환
태그가 달라졌다. 같은 변형의 MIR로 [잘못된 준비와 커밋](refinement/Counterexample.antt)을
따로 증명했다. 이때 선언 130개와 코어 항 417개가 통과했다.

네 정책에 변형을 재실행하면 B·C·D의 `stale-f1`에서만 차이가 생긴다.
아래는 열거한 경로에서 최초 차이까지의 가장 짧은 접두사와 실제 위반을
확정하는 마지막 명령이다.

```text
A.send A.timeout B.send B.rollback B.report A.rollback
x.approve x.read y.approve x.apply x.commit R.send R.rollback R.report
y.read y.apply
y.commit
```

14단계에 F2가 발급됐다. 16단계 `y.apply`에서 원본은 `stale`, 변형은
`applied`다. 17단계에 변형이 승인 F1로 실제 F2를 재등록했다. A는 이미
그 검사를 생략하는 대조군이다. 변형은 Rattle 소스에만 적용했다.

## 빌드 환경과 남은 검증

실행 환경은 macOS arm64, Node.js 24.11.1, PostgreSQL 16.16이다.
송신 서버 `7721201636131172387`과 수신 서버 `7721201636437004322`는 별도
클러스터였다. [결과 JSON](results.json)에 명제, 검사 수, SHA-256과 반례를
기록했다. 네 기록의 공통 SHA-256은
`7430f132564d65f9ff54661868044dda2989a128c91aa97937fcdb745e90a4bf`였다.

[공식 설치 안내](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/README.md)는
x86-64 Linux·AVX2, 일반 빌드 16GiB, 컴파일러 부트스트랩 32GiB를 제시한다.
호스트 메모리는 16GiB, Docker의 x86-64 Linux 환경은 AVX2 지원과 약 7.75GiB가
확인됐다. 컴파일러와 Bazel이 없고 소스 부트스트랩에 필요한 메모리가 부족했다.
아래 첫 명령으로 [사전 점검 기록](build-preflight.txt)을 얻었다.

```sh
docker run --rm --platform linux/amd64 --network none \
  -v "$RATTLE_ROOT/..:/upstream:ro" -v "$PWD/verification/o01/rattle:/o01:ro" \
  -e RATTLE_ROOT=/upstream/rattle debian:bookworm-slim sh /o01/build.sh
```

다음은 충분한 자원을 갖춘 x86-64 Linux에서 실행할 **미검증 빌드 절차**다.
같은 소스 트리와 Rustup, GCC, GNU 도구, Bash 4.4 이상, `bazel`로 설치한
Bazelisk가 필요하다. [빌드 스크립트](build.sh)는 임시 패키지로 복사한
[라이브러리](BUILD.bazel)와 [기본 전술](proofs/Lib.antt)을 검사한다.
`checked=off`는 배포본의 미리 계산한 검사 결과 재사용을 끈다.

```sh
(cd "$RATTLE_ROOT/../antt" && rustup target add x86_64-unknown-linux-musl)
(cd "$RATTLE_ROOT" && ./bootstrap.sh) > "$work/bootstrap.log" 2>&1
sh verification/o01/rattle/build.sh > "$work/bazel.log" 2>&1
```

- **신뢰 경계** — 고정한 참조 프런트엔드, MIR 추출·인자 연결 코드, 스칼라 해석기, AnTT의 커널과 네이티브 확장을 신뢰한다. 이 해석기와 공식 MIR 전체 의미론의 동치는 증명하지 않았다. [공식 위협 모델](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/docs/THREAT_MODEL.md)이 다루는 소유권·메모리 안전성, 백엔드와 실행 파일의 보장은 아직 검사하지 못했다.
- **DB 가정** — 한 테넌트·이벤트·업무 키, 정확한 동등성 입력, 권한과 롤백 증거의 신뢰성, 토큰 비재사용, DB별 직렬화·원자적 기록, 재전송 기간 내 최초 결과 보존을 가정한다. [O01-4의 관측 범위](../paths/README.md#구현과-관측-경계)에서 실제 차단, 커밋 전후 가시성, 롤백, 최초 결과 보존을 확인했다.
- **제외한 보장** — 모든 장애 순서, 기록 만료, 외부 메시지 전달과 효과, 영구 장애 시 진행, TypeScript·SQL·JS 어댑터 전체의 동치는 다루지 않았다. npm 패키지와 NestJS 런타임은 변경하지 않았다.
