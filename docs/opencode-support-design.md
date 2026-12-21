# OpenCode 지원 설계 (`conn-mcp`)

상태: 설계 확정 · 2026-12-21, AK:A 설계01 (Task #138)

## 배경과 목표

`conn-mcp`가 Claude Code, Codex, Claude Desktop, Cursor, Antigravity와 같은 방식으로 OpenCode의 전역 MCP 설정(`opencode.json` / `opencode.jsonc`)에 `connmcp_<kind>` 세션 서버와 개별 연결 항목을 등록·동기화·가져오기·해제할 수 있게 한다.

## 로컬 OpenCode(`1.4.3`) 확인 사실

- **전역 설정 디렉터리 우선순위**:
  1. `OPENCODE_CONFIG_DIR` 환경 변수 (설정되어 비어 있지 않을 때)
  2. `XDG_CONFIG_HOME` 환경 변수 아래 `opencode` (`$XDG_CONFIG_HOME/opencode`)
  3. 기본값: `~/.config/opencode` (Windows 포함 전 플랫폼 동일, `opencode debug paths`로 검증)
- **설정 파일**: `opencode.json`과 주석·후행 쉼표를 허용하는 `opencode.jsonc`를 모두 지원한다. 두 파일이 모두 존재할 때 OpenCode는 `opencode.json` 위에 `opencode.jsonc`를 병합하므로 `opencode.jsonc`가 우선한다.
- **CLI 제약**: `opencode mcp add`는 대화형 전용이며 비대화형 플래그가 없고, `opencode mcp remove` 명령도 없다. 따라서 설정 파일을 직접 atomic하게 수정한다.
- **MCP 서버 스키마 (`1.4.3` 검증 및 공식 스키마 `https://opencode.ai/config.json` 대조)**:
  - OpenCode `1.4.3`은 루트 `"mcp"` 객체 바로 아래에 서버 이름을 두는 평탄 구조(`mcp.<name>`)만 허용한다. v2 예고 구조인 `mcp.servers.<name>`은 `1.4.3`에서 `Invalid input mcp.servers` 오류로 거부된다.
  - 반면 `mcp.<name>`은 `1.4.3`에서 정상 동작하며 v2 스키마에서도 하위 호환으로 허용된다.

```json
{
  "mcp": {
    "connmcp_db": {
      "type": "local",
      "command": ["C:\\nvm4w\\nodejs\\node.exe", "C:\\Users\\...\\conn-mcp\\lib\\db.js", "--catalog"],
      "environment": {
        "CONN_MCP_HOME": "C:\\custom\\path"
      }
    }
  }
}
```

## 설계 상세

### 1. 클라이언트 ID와 표시 이름

- `src/_defs/index.ts`의 `CLIENT_LABELS`에 `opencode: "OpenCode"`를 추가한다.
- 각 kind의 `ConfigTargetId` 유니온(`src/kinds/{db,s3,ssh,wsl}/_types/`)에 `"opencode"`를 추가한다.
- 각 kind의 CLI 도움말(`src/kinds/{db,s3,ssh,wsl}/cli.ts`) 및 대상 오류 메시지(`src/kinds/s3/modules/manage/index.ts`)에 `opencode`를 반영한다.

### 2. 설정 파일 경로 결정 (`opencodeConfigPath`)

- 기준 디렉터리 `configDir`:
  - 테스트/명시적 `homeDirectory` 옵션이 주어지면 `path.join(homeDirectory, ".config", "opencode")`를 사용한다 (`configDir` 옵션으로 직접 지정도 허용).
  - 그렇지 않으면 `OPENCODE_CONFIG_DIR` → `XDG_CONFIG_HOME/opencode` → `path.join(os.homedir(), ".config", "opencode")` 순으로 해석한다.
- 파일 선택:
  - `opencode.jsonc`가 존재하면 `opencode.jsonc`를 선택한다 (단, `opencode.json`만 존재하거나 둘 다 없으면 `opencode.json`을 선택한다).
- `detected`: `findExecutable("opencode") != null || fs.existsSync(configPath) || fs.existsSync(configDir)`.

### 3. JSONC 파싱 및 주석 보존 수정 (`jsonc-parser`)

- `package.json` 의존성에 `jsonc-parser`를 추가한다 (`npm.concos`와 동일한 경량 무의존성 라이브러리).
- `src/modules/registration/targets/opencode.ts`에 `createOpenCodeTarget()`를 구현한다.
- **읽기 (`readEntries`, `hasEntry`)**:
  - `parseTree(..., { allowTrailingComma: true })`로 JSON/JSONC를 파싱한다. 구문 오류나 중복 키, 루트가 객체가 아닌 경우 예외를 던져 파일을 덮어쓰지 않는다.
  - 루트의 `mcp` 객체(객체가 아니면 예외)에서 항목을 읽는다.
  - `type === "local"`이고 `command`가 비어 있지 않은 문자열 배열인 항목만 `McpServerEntry`로 변환한다:
    - `command = entry.command[0]`
    - `args = entry.command.slice(1)`
    - `env`: `entry.environment`의 문자열 값만 복사 (`Object.create(null)`).
  - `hasEntry(name)`는 `mcp` 객체에 해당 키가 존재하는지 확인한다 (`type: "remote"` 등 비-local 서버와의 이름 충돌도 감지).
- **쓰기 (`writeEntry`)**:
  - `updateConfigFile`을 통해 atomic하게 기록한다.
  - 기존 파일이 비어 있거나 없으면 `{}\n`에서 시작하고, 기존 들여쓰기·개행·주석을 `jsonc-parser`의 `modify` + `applyEdits`로 유지한 채 `["mcp", name]`만 갱신한다.
  - 변환 규칙:
    - `type: "local"`
    - `command: [entry.command, ...entry.args]`
    - `environment`: `Object.keys(entry.env).length > 0`일 때만 포함 (빈 객체면 키 생략; 기존 항목에 `environment`가 있었다가 비워지면 제거).
  - `writeOptions?.replace !== true`이고 기존 항목이 `type === "local"`이면 사용자가 직접 넣어 둔 `enabled`, `timeout`, `cwd` 같은 클라이언트 전용 필드를 보존한다.
- **삭제 (`removeEntry`)**:
  - `modify(..., ["mcp", name], undefined, ...)`로 `mcp.<name>`만 제거하고 나머지 주석과 설정을 보존한다.

### 4. 타깃 등록 연결

- 공유 등록 타깃: `src/modules/registration/targets/index.ts`의 `listConfigTargets()`에 `createOpenCodeTarget()` 추가 및 re-export.
- 4개 kind 개별 `--target` 경로: `src/kinds/{db,s3,ssh,wsl}/modules/manage/targets/index.ts`에 `@/modules/registration/targets/opencode`의 `createOpenCodeTarget()` 추가 (`createAntigravityTarget`과 동일한 패턴).
- 문서 반영: `docs/db/design/registration.md`의 지원 클라이언트 목록과 어댑터 설명에 OpenCode 추가.

## 인수 검증 기준

1. `npm run build` (`typecheck` + `tsup`) 및 `npm test` 전체 통과.
2. OpenCode 타깃 전용 단위/통합 테스트 추가 및 통과:
   - `OPENCODE_CONFIG_DIR`, `XDG_CONFIG_HOME`, 기본 `~/.config/opencode` 경로 해석
   - `opencode.json` 생성, `opencode.jsonc` 기존 파일 우선 선택 및 주석/후행 쉼표 보존
   - `McpServerEntry` ↔ OpenCode `{ type: "local", command: [...], environment? }` 왕복 변환 (빈 env 생략, 기존 `enabled`/`timeout`/`cwd` 보존, `replace: true` 시 전체 교체)
   - `remote` 서버와의 이름 충돌 감지(`hasEntry`), 잘못된 JSON/중복 키 거부
   - `Registry` 통합 흐름: `register(["opencode"])` → `write` / 세션 모드(`connmcp_db`) → `sync` → `remove` / 해제
   - 실제 설치된 `opencode debug config`로 생성한 `opencode.json`이 유효성 검사를 통과하는지 확인 (로컬에 `opencode`가 있을 때).
