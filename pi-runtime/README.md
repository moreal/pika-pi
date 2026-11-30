# 헤드리스 Pi 실행 검증

저장소 루트에서 Nix 개발 셸을 열고 Yarn으로 Pi SDK 1.7.0을 설치한다.

```sh
nix develop
yarn --cwd pi-runtime install --immutable
yarn --cwd pi-runtime test
```

Homebrew로 설치한 Pi SDK 1.7.0을 쓰려면 설치 대신 다음 명령을 실행한다.

```sh
export PI_SDK_DIR="$(brew --prefix pi-coding-agent)/libexec/lib/node_modules/@earendil-works/pi-coding-agent"
yarn --cwd pi-runtime test
```

## CLI 계약

표준 입력으로 버전 1 JSON 객체 하나를 보내고 입력을 닫는다. `role`은 `orchestrator` 또는 `reviewer`이며 `prompt`는 공백 이외의 문자를 포함해야 한다.

```sh
printf '%s\n' '{"version":1,"role":"reviewer","prompt":"Load your skill."}' | yarn --cwd pi-runtime start
```

표준 출력으로 JSON 객체 하나를 반환한다. 성공 시 종료 코드는 0이다.

| 필드 | 값 |
| --- | --- |
| `version`, `ok` | `1`, `true` |
| `role`, `sessionId`, `piVersion` | 요청 역할, Pi 세션 ID, SDK 버전 |
| `skills`, `tools` | 모델이 받은 스킬과 도구의 이름 |
| `toolCalls` | Pi 도구 종료 이벤트별 `{name, ok}` |
| `messages` | 사용자와 에이전트의 공개 텍스트, 도구 호출과 결과의 `toolCallId` |
| `toolEvents` | `{id, name, request, response, ok, span}` 형태의 Pi 도구 실행 기록 |
| `span` | 턴의 `{traceId, spanId, parentSpanId?, startedAtMs, durationMs}` |
| `reply` | Pi가 저장한 마지막 응답 텍스트 |

기존 트레이스에 연결하려면 요청에 `traceId`와 선택적 `parentSpanId`를 제공한다. 각각 32자, 16자의 소문자 16진수이며 전체가 0인 값은 사용할 수 없다. 도구 실행 스팬은 Pi 턴 스팬에 연결된다. 16 KiB를 초과하는 도구 요청과 결과에는 `{truncated: true, preview}`를 기록한다.

실패 시 종료 코드는 1이고 `version: 1`, `ok: false`, `error: {code, message}`를 반환한다. `code`는 `INVALID_REQUEST` 또는 `RUNTIME_ERROR`다.

## 로컬 대화형 CLI

터미널에서 `pika-pi run <agent>`를 실행하고 프롬프트를 한 줄씩 입력한다.
첫 응답과 함께 표시되는 세션 ID로 `pika-pi resume <session-id>`를 실행하면
이전 대화를 이어갈 수 있다. `/exit` 또는 EOF로 종료한다. Ctrl-C는 실행 중인
모델 요청을 중단하고 대화를 닫는다.

한 번에 한 프로세스만 세션을 열 수 있다. 프로세스가 강제 종료되어도
운영체제가 잠금을 해제하므로 같은 세션 ID로 대화를 재개할 수 있다.
이전 버전에서 남긴 `active/` 디렉터리가 있으면 세션을 열 수 없다.
이전 프로세스가 종료됐음을 확인한 뒤 그 디렉터리를 제거하면 재개할 수 있다.

파일 경로 또는 `-`를 마지막 인자로 전달하면 프롬프트를 한 번 실행하고
결과를 JSON으로 출력한다.

### 대화형 도구 샌드박스

기본 설정에서 에이전트는 선택된 스킬을 읽을 수 있다. 커밋된 프로젝트 파일도
읽을 수 있게 하려면 사용자 설정 `~/.config/pika-pi/config.toml`에 아래 정책을
추가한다. `PIKA_USER_CONFIG_FILE`에 절대 경로를 지정해 사용자 설정 파일을
바꿀 수 있다.

```toml
[sandbox]
workspace = "read-only"
network = "none"
timeout_ms = 10000
```

프로젝트와 에이전트 설정의 `sandbox`는 사용자 정책을 좁힐 수 있다.
새 세션은 `--sandbox`로 그 범위를 더 좁힐 수 있다.

```sh
pika-pi run reader --sandbox='{"workspace":"none","network":"none","tools":["read"],"timeout_ms":5000}'
```

JSON 키는 TOML의 `sandbox` 항목과 같다. 생략한 항목은 상위 정책을 따르며,
허용 범위를 넓히는 요청은 거부한다. `resume`은 저장된 제한과 현재 정책을
함께 적용한다. `timeout_ms`는 각 도구 호출의 샌드박스 실행 시간을 제한한다.

`workspace = "none"`은 프로젝트 파일 읽기를 차단한다. `read-only`에서는
`/pika-project/<프로젝트 상대 경로>`로 턴 시작 시점의 Git HEAD에 있는 일반
파일을 읽는다.
작업 트리의 미커밋 변경, 미추적 파일과 심볼릭 링크는 제공하지 않는다.
`resume`은 세션에 저장된 스킬 선택을 사용한다.
선택한 스킬에는 하드 링크가 없는 일반 파일을 사용한다. 읽기 전용 작업
공간은 일반 Git 체크아웃과 등록된 linked worktree를 지원한다. Git 객체
저장소를 심볼릭 링크나 alternates로 연결한 경우에는 열 수 없다.
프로젝트 파일과 스킬은 파일당 128 KiB까지 읽을 수 있다. 선택한 스킬의 합계는
1 MiB까지다. 직렬화된 프로젝트 스냅샷이 32 MiB를 초과하거나 Git HEAD가
없으면 읽기 전용 작업 공간을 열 수 없다.

macOS에서는 `sandbox-exec`, Linux에서는 Bubblewrap을 사용한다. 모델 연결과
세션 저장은 호스트가 담당한다. 읽기 도구는 네트워크가 차단된 샌드박스에서
실행되며, 실행기 초기화에 실패하면 턴을 중단한다.

Bash가 필요한 오케스트레이터에는 사용자 설정의 `[sandbox]`에
`tools = ["read", "bash"]`를 지정한다. 기본 도구는 `read`다. 프로젝트와
에이전트 정책은 도구를 빼거나 빈 목록을 지정할 수 있다. 리뷰어에게는
Bash를 제공하지 않는다.

Bash 호출마다 새 쓰기 가능한 임시 디렉터리를 사용한다. 읽기 전용 프로젝트가
허용되면 `$PIKA_SANDBOX_WORKSPACE`에서 커밋된 파일을 읽을 수 있다.
명령의 표준 출력, 표준 오류, 종료 코드를 반환하며 정책의 실행 시간 한도를
넘으면 종료한다. 명령 입력은 32 KiB, 표준 출력과 오류의 합은 128 KiB로
제한한다. Nix 패키지 또는 Nix 개발 셸의 샌드박스 실행 환경을 사용한다.
macOS 패키지의 Bash는 작업 제어와 동적 내장 함수 로딩을 비활성화한다.

### 샌드박스 자원 한도

운영자 설정의 `[sandbox]`에 `cpu_percent`, `memory_bytes`,
`max_processes`를 선택적으로 지정할 수 있다. CPU 100%는 코어 하나의
실행 시간을 의미한다. 메모리 한도를 설정하면 스왑을 차단한다.
`max_processes`에는 하위 프로세스와 스레드가 포함된다.

```toml
[sandbox]
cpu_percent = 50
memory_bytes = 134217728
max_processes = 32
```

각 도구 호출의 샌드박스와 하위 프로세스에 한도를 적용한다. 프로젝트,
에이전트와 하위 세션은 자원별 한도를 더 낮출 수 있다. Linux에서는
위임된 cgroup v2가 필요하다. macOS에서 한도가 설정된 도구 호출은 전용
Lima 게스트의 Linux cgroup에서 실행한다. 요청한 한도를 적용할 수 없으면
모델을 호출하기 전에 실행을 거부한다. [Linux 실행 설정](../nix/README.md#foreground-cgroup-limits)
· [macOS 실행 설정](../nix/README.md#macos-foreground-tools)

### Bash와 WebFetch의 HTTPS 설정

운영자 설정에서 `webfetch`와 접속을 허용할 HTTPS 출처를 지정한다.
프로젝트, 에이전트, 하위 작업은 허용된 출처와 도구를 줄일 수 있다.

```toml
[sandbox]
tools = ["read", "webfetch"]
network = "allowlisted"
web_origins = ["https://example.com"]
```

Bash와 WebFetch는 같은 출처 정책으로 HTTPS GET을 보낸다. 네트워크 요청을 중개하는 호스트는
DNS 응답에서 공인 IP를 확인해 연결 주소를 고정하며, 리디렉션과 자격 증명이
포함된 URL은 거부한다. 응답은 UTF-8 텍스트 최대 48 KiB다. Bash 도구를
허용한 경우 호출마다 전용 Unix 소켓을 제공하며 직접 네트워크 연결은 차단한다.
`tools`에 `bash`를 추가한 뒤 Bash에서 다음 명령으로 JSON 응답을 받을 수 있다.

```sh
curl -fsS --unix-socket "$PIKA_EGRESS_SOCKET" --get \
  --data-urlencode 'url=https://example.com/' http://pika/v1/fetch
```

### 위임과 Swarm

에이전트의 `delegates`에 위임할 대상을 지정하면 모델에 `delegate` 도구가
제공된다. 각 작업에는 대상 에이전트, 작업 범위와 지시(`instructions`),
제출할 근거(`evidence`), 검증 절차(`verification`)가 필요하다.
세 필드는 하위 세션에 함께 전달되며, 빈 필드가 있으면 전체 요청을 거부한다.
스킬 목록은 선택 사항이다.
스킬 목록을 생략하면 해당 에이전트의 기본 스킬을 사용한다. 빈 목록은 스킬 없이
실행한다. `delegate`의 작업과 `swarm`의 워커 슬롯마다 선택적으로
`sandbox` 객체를 전달해 상위 세션과 하위 에이전트가 공통으로 허용한 범위를
더 좁힐 수 있다. 모든 대상을 검증한 뒤 별도 세션으로 시작하고, 요청 순서대로 성공
응답과 실패를 돌려준다.

사용자 설정 `~/.config/pika-pi/config.toml`과 프로젝트 설정 `.pika-pi/config.toml`에
이름이 있는 워크플로를 정의할 수 있다. `pika-pi config <agent>`는 해당 에이전트가
코디네이터인 워크플로를 반환한다.

```toml
[agents.review-lead]
role = "orchestrator"
delegates = ["correctness", "tests"]

[agents.correctness]
role = "reviewer"

[agents.tests]
role = "reviewer"

[workflows.review]
coordinator = "review-lead"
workers = [
  { slot = "correctness", agent = "correctness" },
  { slot = "tests", agent = "tests" },
]
concurrency = 2
aggregation = "review-findings"
```

코디네이터는 `orchestrator` 역할을 명시하고 모든 워커 에이전트를 `delegates`에
포함해야 한다. 워커 슬롯 이름은 워크플로 내에서 고유하며, 선언 순서대로 반환된다.
프로젝트 설정은 같은 이름의 워크플로에서 명시한 필드만 바꾸고, `workers`를 지정하면
목록 전체를 교체한다.

대화형 코디네이터는 `swarm`으로 구성된 슬롯에 작업을 보낸다.
각 슬롯에 동일한 세 가지 작업 필드가 필요하다.
`aggregation = "ordered-results"`는 슬롯별 응답을 수집한다.
`review-findings`는 워커가 제출한 JSON의 파일 경로, 줄 번호, 근거, 심각도를
검사하고 같은 발견 사항을 합친다. Git diff 근거 검증이 필요한 리뷰는
[Central의 리뷰 워크플로](../central/README.md#review-swarm)를 사용한다.

루트 턴에서 동시에 최대 8개의 하위 세션을 실행하며, 한 번에 최대 16개,
전체 턴에서 최대 64개 하위 작업을 접수한다. 위임 깊이는 4단계이며,
현재 경로에 이미 있는 에이전트로 다시 위임할 수 없다. 워커의 샌드박스 권한은
호출자의 범위 안에서 더 제한할 수 있다. 읽기 전용 프로젝트를 공유하는 워커는
같은 Git 스냅샷을 각자의 샌드박스에서 읽는다. Ctrl-C는 실행 중인 하위 세션에도 전달된다.

`pika-pi session show <session-id>`는 저장된 메시지와 도구 호출을 출력한다.
루트 세션에서 하위 실행 ID를 찾을 수 있다. 하위 세션의 조회 결과에는 부모
세션 ID와 실행 상태가 포함된다.

## 로컬 CLI의 OpenTelemetry

`pika-pi run`과 `pika-pi resume`에서 OTLP/HTTP JSON을 활성화하려면 수집기 주소를 지정한다.

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
```

공용 주소에는 신호별 경로 `/v1/traces`, `/v1/metrics`를 붙인다. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`와 `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`는 지정한 URL을 그대로 사용한다. `OTEL_EXPORTER_OTLP_HEADERS`와 `OTEL_EXPORTER_OTLP_TIMEOUT`으로 헤더와 최대 대기 시간(밀리초, 기본 1000)을 설정할 수 있다. 각 신호의 `_HEADERS`와 `_TIMEOUT` 값이 공용 설정보다 우선한다.

CLI 호출마다 새 trace에 사용자 턴, 에이전트 실행, 도구 호출을 기록한다. 대화형 호출의 여러 턴은 하나의 `pika.cli.session` span 아래에 기록한다. 같은 세션을 재개하면 trace ID가 바뀌고 세션 ID가 유지된다. 프롬프트, 스킬 및 코드 본문, 도구 인자와 결과, 자격 증명은 내보내기 데이터에서 제외한다. `pika.agent.duration` 히스토그램은 에이전트 역할과 성공·실패·취소 상태로 집계한다. 수집기에 연결할 수 없어도 실행 결과는 유지된다.

프로바이더를 사용하는 로컬 세션은 Pi가 완료 또는 실패로 반환한 모델 요청을
`$PIKA_SESSIONS_DIR/<session-id>/model-requests/<request-id>.json`에 저장한다.
Pi가 모델 스트림을 새로 여는 재시도는 각각 기록한다. 프로바이더 전송 계층 내부의
재시도는 같은 SDK 스트림에 포함된다. 토큰 사용량이 보고되지 않으면 `usage`가
`null`이다. 생성 출력 지연은 첫 생성 조각을 기준으로 한다. 생성 속도는 두 개 이상의
생성 조각과 보고된 출력 토큰 수가 있을 때 첫 조각부터 마지막 조각까지의 시간으로 계산한다.

OTLP에서는 모델 요청 span과 `gen_ai.client.operation.duration`,
`gen_ai.client.token.usage`, `pika.model.time_to_first_output`,
`pika.model.output_tokens_per_second` 히스토그램을 제공한다.
세션과 요청 ID는 span에만 기록한다.

### Central 예산을 사용하는 로컬 세션

`PIKA_CENTRAL_URL`, `PIKA_ADMIN_TOKEN_FILE`, `PIKA_BUDGET_PROJECT`,
`PIKA_BUDGET_RATE_VERSION`을 설정한다. Central에는 프로젝트와 각 모델의 요율
버전이 먼저 등록되어 있어야 한다. 실행별 집계에는 세션 ID를 기본으로 사용한다.
`PIKA_BUDGET_RUN`으로 별도의 실행 ID를 지정할 수 있다.

Pi가 추정한 입력 토큰과 요청의 최대 출력 토큰을 기준으로 모델 호출 전에 예약한다.
예약에 실패하면 해당 모델 호출을 시작하지 않는다. 예산 적용 시 Pi에 공급자
전송 계층 재시도를 끄도록 요청하므로 Pi 세션이 다시 시도할 때 새 예약을 얻는다.
공급자가 보고한 토큰으로 정산하며, 미보고 요청은 Central에서 예약을 유지한다.
정산이 실패하면 기록은 디스크에 남고, 같은 Central과 프로젝트로 세션을 재개할 때
미결 정산을 재전송한 뒤 다음 모델 호출을 시작한다.
예산 조회와 요율 등록은 [Central API](../central/README.md#model-usage-and-project-budgets)를 사용한다.
위임된 모델 호출도 같은 루트 실행 예산에 포함되며, 루트 세션을 재개하면
하위 세션에 남은 미결 정산을 모델 호출 전에 재전송한다.

## 검증 범위

`roles.toml`은 역할마다 스킬 하나와 `read`를 지정한다. 각 실행은 새 Pi 세션과 임시 작업 디렉터리를 사용한다. 고정 모델은 Pi가 전달한 스킬을 확인하고 실제 `read` 호출을 생성한다. Pi가 도구 결과를 모델에 돌려주면 고정 모델은 그 텍스트를 응답으로 반환한다.

고정 모델은 프로세스 내부에서 실행된다. 테스트에는 모델 계정과 API 키가 필요 없다.
별도의 대화형 CLI 테스트는 로컬 호환 프로바이더와 실제 OS 샌드박스를 사용해 세션
저장과 재개, 스킬 읽기, 프로젝트 파일 접근 제한을 검증한다.

## Pi Durable 1.7.0 복구 검증

`verify-durable.mjs`는 세 도구를 병렬 실행한다. 한 도구의 결과가 저장되고,
다른 도구가 실행 중이며, 외부 쓰기를 수행한 도구의 결과가 아직 저장되지
않았을 때 프로세스를 강제 종료한다. SQLite 백업을 새 프로세스에서 열면
대화와 제출 ID가 유지된다. 완료된 도구는 재실행되지 않고, 재실행을 허용한
도구는 같은 작업 ID와 저장된 작업 키로 이어진다. 외부 쓰기 결과는
`interrupted`로 기록되고 해당 도구는 다시 실행되지 않는다.
[Pi Durable 복구와 도구 정책](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#persist-and-resume)

저장소 루트에서 Node 24 이상으로 실행한다. 검증기는 고정된 모델 응답을
사용하며 패키지는 임시 디렉터리에 설치한다.

```sh
evaluation=$(mktemp -d)
npm install --prefix "$evaluation" --ignore-scripts --no-audit --no-fund \
  @earendil-works/pi-durable@1.7.0 @earendil-works/pi-ai@1.7.0 @earendil-works/chord@1.7.0
cp pi-runtime/verify-durable.mjs "$evaluation/"
node "$evaluation/verify-durable.mjs" capture "$evaluation/handoff"
node "$evaluation/verify-durable.mjs" resume "$evaluation/handoff"
```

다른 호스트에서 재개할 때는 검증기와 같은 의존성을 준비하고 `checkpoint.sqlite`과
검증용 `expected.json`을 새 디렉터리로 옮긴 뒤 `resume`을 실행한다. macOS에서
캡처한 백업을 ARM64 Linux에서 재개해 이 경로를 검증했다. SQLite 백업 API는
WAL에 커밋된 내용도 복사한다. [SQLite Online Backup API](https://www.sqlite.org/backup.html)

모델 응답 도중 종료했을 때 재시도 한도 0은 실패를 기록했고, 한도 1은 모델을
한 번 더 호출했다. 같은 요청 ID로 다른 내용을 제출하면 원래 제출이 반환된다.
pika-pi는 요청 내용의 충돌 검사와 모델 호출의 재시도 책임을 유지해야 한다.
[Pi Durable 재시도 정책](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#failures-and-recovery)

별도의 취소 검증에서 실행 중인 도구에는 취소 신호가 전달됐고, 대기 중인 도구의
취소 훅은 강제 종료 이후 재호출될 수 있었다. 외부 쓰기와 취소에는 외부 시스템이
인식하는 중복 방지 키가 필요하다. 제출 상태가 `done`이어도 중단된 도구 결과는
별도로 확인해야 한다. [Pi Durable 도구 대기와 취소](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#tools-that-park)

등록된 Device 사이에서는 Central이 체크포인트를 저장하고, 같은 작업의
새 임대를 받은 Device가 이전 상태를 읽는다. macOS 통합 검증기는 두
Device를 등록해 첫 Device를 강제 종료하고 두 번째 Device에서 같은 대화와
제출 ID로 이어간다. 완료된 도구 결과의 재사용, 중단된 도구의 안정적인
작업 ID, 이전 임대의 쓰기 차단을 확인한다.
[Device 통합 검증](../device/README.md#runtime-checkpoints)

Durable 상태에 작업 경로를 저장하는 러너는 Device 간 샌드박스 내부 경로를
맞춰야 한다. 부분 재개 중 모델 브로커를 쓰려면 모델 요청을 저장된 작업
ID에 연결해야 한다.
[Pi Durable 환경과 저장소](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#environment)

현재 Central 리뷰는 브로커가 정산된 모델 응답을 재생하는 방식으로 Device를
교체할 수 있다. [Device 리뷰 체크포인트](../central/README.md#device-review-checkpoints)

## 검토 턴 계약

`command: "review"`를 지정하면 역할과 단계에 따라 검토 도구가 달라진다. 각 요청에는 `version: 1`과 `prompt`가 필요하다.

| 요청 | 추가 응답 필드 |
| --- | --- |
| `role: "orchestrator", phase: "plan"` | `actions`에 `{type: "delegate", profile, scope}` 두 건과 `{type: "wait"}` 한 건 |
| Device에 배정된 `role: "orchestrator", phase: "plan", workflow, structuredBriefs: true` | `actions`에 `{type: "swarm", workflow, workers}` 한 건. 각 슬롯의 `{slot, scope, evidence, verification}`을 포함한다. 세 문자열의 합은 슬롯별 4,000 UTF-8 바이트까지 허용한다. |
| 기존 Device 계획 요청에서 `structuredBriefs`가 생략됨 | 각 슬롯에 `{slot, scope}`를 반환한다. |
| `role: "reviewer", profile` | `report`에 프로필, 검토 근거인 `evidence`, 발견 사항인 `findings` |
| `role: "orchestrator", phase: "synthesize", reports` | `actions`에 `{type: "finalize", findings}` 한 건 |

검토 프로필은 `correctness`와 `tests`다. 각 근거는 `{file, line, evidence}`이며 발견 사항에는 `message`가 추가된다. 합성 턴은 서로 다른 프로필의 보고서 두 건을 받는다.

샌드박스 실행기는 Pi CLI에 검증된 절대 경로로 `--sdk-dir PATH --artifact PATH`를 넘긴다. `--artifact`가 있으면 런처가 지정한 작업 디렉터리에 Pi 임시 데이터를 만든다. 검토 worker의 `review_patch` 도구가 이 경로에서 검토할 Git 패치를 읽는다. `PIKA_SANDBOX_INPUT`과 로컬 테스트용 `patch` 문자열도 받을 수 있다.

고정 모델의 correctness 검사는 추가된 TODO와 FIXME 주석을 찾는다. tests 검사는 추가된 테스트 파일과 테스트 코드를 파일 이름으로 확인한다. 각 검사는 보고서에 Git 패치에서 읽은 새 파일 기준 줄 번호와 텍스트를 담는다. 추가된 줄이 없는 패치는 빈 근거 목록을 반환한다.
