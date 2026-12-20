# O01-10 · 제품 반영 및 릴리스 검토

**2026-12-20 완료.** Outbox v0.5.0의 공개 API와 SQL을 유지하고 운영 문서를
수정했다. [설치본 검사](check.mjs)에서 O01-7~9의 253회, 2,275단계가 고정한
기대값과 일치했다. 이 문서는 로컬 배포 후보 검토 결과다. 버전을 올리거나
태그를 생성하거나 패키지를 게시하지 않았다.

## 제품 결정

- [README](../../../README.md#recover-a-failed-event), [USAGE](../../../USAGE.md#when-the-receiver-outcome-is-uncertain),
  [도구용 안내](../../../llms.txt)와 [변경 이력](../../../CHANGELOG.md)에 운영 판단을 반영했다.
  조회가 비어 있어도 선행 전송은 나중에 커밋할 수 있다. 실패 토큰은 한 실패
  회차의 재등록만 제어한다. 재등록 영수증을 조회할 때도 현재 권한을 확인한다.
- 이미 확정된 동일 업무는 최초 결과를 복구한다. 지문이 다르면 충돌을 처리한다.
  업무 확정 여부가 불명이고 수신 중복 방지를 확인할 수 없으면 운영자 재시도를
  보류한다. 자동 전달을 포함해 같은 키·지문·최초 결과를 업무와 함께 보존해야 한다.
  키 없는 단일 재시도 실험의 전제는 실제 운영의 일반적 보장이 아니다.
- 수신 업무의 식별자, 보존 기간, 모든 시도의 종료 증거는 송신 DB만으로 결정할 수 없다.
  기존 관리 API에 수신 완료 추측이나 자동 재시도 우회를 추가하지 않았다.
  Actions, Idempotency, Inbox와 Prisma 검증 환경은 별도 소비자에만 설치한다.
  루트 npm 의존성, 런타임 코드, 마이그레이션은 바꾸지 않았다.
- 문서 변경은 다음 릴리스에 포함할 수 있다. 이 검토로 즉시 새 버전을 게시할
  필요는 없다. 배포 시에는 통상적인 태그·CI·소비자 호환성·출처 확인을 거친다.

## 완료 기준과 실제 결과

| 검사 | 소스 실행 | 로컬 tarball 설치 후 |
|---|---|---|
| [O01-2 두 DB 참조 대조](../postgres/README.md) | 128회, 1,748단계 일치 | 대상 외 |
| [O01-4~6 고정 회귀](../frozen/README.md) | 604회, 13,552단계 일치 | 대상 외 |
| [O01-7 보존](../retention/README.md) | 184회, 1,744단계 일치 | 동일 |
| [O01-8 연동](../workflow/README.md) | 18회, 131단계 일치 | 동일 |
| [O01-9 정상 처리](../progress/README.md) | 51회, 400단계 일치 | 동일 |

중복이 예상되는 약한 정책과 보호 제거 대조군도 포함한다. 일치는
실행마다 명령·응답·각 DB 관측이 모델과 같다는 뜻이다. O01-2 입력은 O01-4에
포함된다. 서로 다른 경로 수로 합산하지 않는다.

- 설치 전 기본 검사 34개가 Node 22.24.0과 24.24.0의 읽기 전용, 네트워크 차단
  컨테이너에서 각각 통과했다. 설치 후 Node 24.23.0에서 기본 34개와 Jest
  339개, lint, build, 호환성 정책과 워크플로 정책이 통과했다.
  O01-4~9의 고정 JSONL 12개 SHA-256과 기존 O01-4~6 원본 보존을 확인했다.
- Node 24.23.0, npm 11.21.3, PostgreSQL 16.16, NestJS 11.2.8, Prisma 7.10.1.
  로컬 작업 트리의 @nestarc/outbox 0.5.0, npm Actions 0.2.0,
  Idempotency 1.2.0, Inbox 0.2.0을 사용했다. O01-7은 Outbox와 Inbox만 호출한다.
  [검증 소비자 잠금 파일](../consumer/package-lock.json)에 설치 버전과 무결성 값이 있다.
- [릴리스 도구](../../../scripts/release-artifact.js)로 생성한 파일은 163개 항목,
  95,178바이트, SHA-256 `c57f17c02967881ee04ca1c68766f7d72755f19eb62eac509b4e219afbc0275f`다.
  허용 목록, 문서의 상대 경로, 크기, 무결성과 verification 제외를 확인했다.
  설치 전후 동일한 파일을 검증했고 오프라인 모의 게시의 SHA-512도 일치했다.
- 임시 앱에 Outbox TypeScript 소스를 복사하지 않았다. 잠금 파일에 이 tarball만
  추가하고 strict peers로 설치해 npm ls와 모듈 경로를 검사했다. 각 단계는
  독립된 송수신 서버 쌍에서 시작했다. PostgreSQL 관측 JSONL을 단계별로
  검사한 뒤 원본 기대값과 바이트 단위로 대조했다.
  최초 실행의 macOS 임시 경로 별칭 문제는 실제 디렉터리 경로로 정규화해 해결했다.

## 재현 순서

저장소 루트에서 Node 24.23.0, npm 11.21.3, Docker를 사용한다. 처음 설치할 때
패키지와 Prisma 실행 파일, PostgreSQL 이미지를 내려받아야 할 수 있다.

```sh
set -e
node --test
npm ci
npm run lint
npm run build
npm run test:compatibility-policy
npm run test:workflow-policy
npm test -- --runInBand
for dir in frozen retention workflow progress; do
  (cd "verification/o01/$dir" && shasum -a 256 -c SHA256SUMS)
done
sh verification/o01/postgres/run.sh
sh verification/o01/postgres/run.sh --frozen
(cd verification/o01/consumer && npm ci --ignore-scripts --strict-peer-deps && npm run generate)
for stage in retention workflow progress; do
  sh verification/o01/postgres/run.sh --"$stage"
done
node verification/o01/release/check.mjs
```

Linux에서는 shasum 대신 sha256sum을 쓸 수 있다. 각 검사에서 Docker가 일회용
서버를 정리한다. 설치본 검사는 임시 소비자와 tarball도 종료 시 정리한다.

## 검증 범위

로컬에서 소스와 단일 NestJS·Prisma 조합의 설치본을 검사했다. 전체 릴리스
매트릭스, 원격 CI, 실게시와 출처 확인, 과거 증명 재빌드는 수행하지 않았다.
독립된 PostgreSQL 커밋, 실험용
승인 권한·보존 정책과 지정된 장애 순서에서의 결과만 다룬다. 실제 브로커와
외부 서비스의 정확히 한 번 실행, 무한 장애에서의 진행은 보장하지 않는다.
