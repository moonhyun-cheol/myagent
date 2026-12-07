# MY Agent 프로그램 구조 문서 (AI 작업자용)

> [!SUMMARY]
> - 이 문서는 **AI가 MY Agent 코드를 읽고 구조를 개선할 때** 먼저 읽는 지도다. 사람용 해설이 아니라, 어디를 고치면 어디가 영향을 받고 무엇으로 검증하는지에 집중한다.
> - 시스템 프롬프트 개선은 **별도 작업**이다. 프롬프트 조립·중복·꼬임(K1~K10)은 `docs/prompt-management-analysis.md`가 다룬다. 이 문서는 프롬프트 내용을 고치는 방법을 다루지 않는다.
> - 구조: WPF 셸(`shell/CqrPa.Shell`) → 로컬 Node API(`core/src`, 빌드 `core/dist`) ← WebView2 화면(`ui/workspace`). 모든 대화 요청은 `routes/dispatch.ts` → `chat/chat-orchestrator.ts`를 지난다.
> - `core/src`는 34개 폴더 324개 `.ts` 파일이고, `agent/`(105개)가 가장 크다. `chat ↔ agent`는 서로 부르는 관계라(21건·11건) 경계를 바꿀 때 가장 조심해야 한다.

> [!INFERENCE] 추론 전제
> - 근거: `AGENTS.md`, 루트 `package.json`·`ui/workspace/package.json`의 scripts, `core/src` 폴더별 파일 수와 폴더 간 import 건수(2026-12-02 스크립트 집계), REA `core/dist` 전체 정적 분석(JS 646개, 파싱 실패 0), `shell/CqrPa.Shell` 파일 목록, `core/src/chat/chat-orchestrator.ts`·`core/src/routes/dispatch.ts` 직접 읽은 내용.
> - 범위: 모듈 "역할"은 파일 이름·대표 함수·import 관계로 요약했다. 모든 함수를 읽은 것은 아니다. "개선 후보"(6장)는 구조 데이터에서 끌어낸 추론이며, 실제로 고쳐도 되는지는 각 후보마다 다시 확인해야 한다.
> - 실행 중 동작(순서·시간)은 측정하지 않았다.

---

## 0. AI 작업자 사용 규칙

이 문서를 근거로 작업할 때 지킬 것.

1. **이 문서는 출발점이지 근거가 아니다.** 파일 내용에 대해 말하거나 고치기 전에는 해당 파일을 직접 읽는다(`AGENTS.md` P0-1). 문서와 코드가 다르면 **코드가 이긴다**(ADR-RE-002).
2. **경로·API·UI 이름을 지어내지 않는다.** API 경로는 `core/config/defaults/product-facts.json`의 `api_routes`, 셸·화면 이름은 `core/config/defaults/ui-facts.json`에서 확인한다.
3. **버전 숫자를 문서나 코드에 적지 않는다.** 매번 `manifest.json`·`channels/stable.json`을 읽는다.
4. **작업 단위마다 검증한다.** 3장의 "변경 유형별 검증" 표에서 해당하는 검사를 고른다. UI 변경은 `tsc`만으로 완료가 아니다(P0-4).
5. **구조 개선과 프롬프트 개선을 한 커밋에 섞지 않는다.** 프롬프트 문구·조립 순서를 바꾸면 에이전트 앞부분 캐시와 스냅샷(`tools/prompt-snapshots`)이 바뀐다. 구조 리팩터링은 `npm run verify:system-prompt-snapshot`이 **그대로 통과해야** 한다.
6. **룰북을 제품 저장소에 넣지 않는다.** `rulebook/` 폴더를 만들거나 RULEBOOK 본문을 복사하지 않는다(ADR-RE-008).

---

## 1. 구조 한눈에 보기

### 1-1. 실행 순서 (확인된 사실)
1. 셸 `ApiProcessHost.cs`가 `runtime\node\node.exe`로 `core\dist\main.js`를 실행한다.
2. `core/src/main.ts`가 `startApiServer(port)`로 로컬 HTTP API를 연다(`api-server.ts`).
3. 같은 API가 화면 파일을 내려준다(`routes/dispatch.ts`의 `sendWorkspaceIndex`). WebView2가 이 페이지를 띄운다.
4. 화면은 `POST /chat/stream`(SSE) 등을 부른다.
5. 업데이트는 셸 쪽(`UpdatePollingService.cs`, `UpdateService.cs`)과 별도 실행 파일 `MYAgent.Updater`가 맡는다.

### 1-2. 계층과 의존 방향

```mermaid
flowchart LR
  subgraph Desktop["데스크톱"]
    Shell_Host["shell CqrPa.Shell"]
    Web_UI["ui workspace"]
  end
  subgraph Core["core src"]
    Entry["main · api-server"]
    Routes["routes dispatch"]
    Chat["chat"]
    Agent["agent 105"]
    Skills["skills"]
    Providers["providers"]
    Security["security"]
    Sessions["sessions · memory"]
    Features["automaton · browser · ssh 등"]
  end
  Store["config defaults · modules · data"]
  LLM["외부 · 로컬 LLM"]
  Shell_Host -->|node 실행| Entry
  Web_UI -->|HTTP SSE| Routes
  Entry --> Routes
  Routes --> Chat
  Routes --> Agent
  Chat <-->|21 / 11| Agent
  Chat --> Skills
  Chat --> Providers
  Agent --> Providers
  Agent --> Security
  Chat --> Features
  Agent --> Sessions
  Providers --> LLM
  Store -.-> Chat
  Store -.-> Skills
  classDef hot fill:#ffe8cc,stroke:#d9480f,stroke-width:2px;
  class Chat,Agent hot
```

화살표 옆 숫자는 폴더 간 import 건수다. 주황색 두 폴더는 서로를 부르는 관계라 변경 영향이 크다.

---

## 2. 모듈 지도

### 2-1. `core/src` 폴더 (파일 수는 2026-12-02 집계)

| 폴더 | 파일 | 역할 | 먼저 읽을 파일 |
|---|---|---|---|
| `agent/` | 105 | 도구 실행 에이전트 루프, 도구 정의·실행·승인, Evidence/TODO, 맥락 조립, 검증 | `agent-run-loop.ts`, `agent-run-step-loop.ts`, `agent-tool-definitions.ts`, `agent-tool-execute.ts`, `agent-context-assembler.ts` |
| `providers/` | 27 | 모델 업체별 전송(Responses·Anthropic Messages·Chat Completions), 클라우드 채팅, 사용량 기록 | `openai-compatible.ts`, `provider-wire-api.ts`, `cloud-chat.ts` |
| `chat/` | 22 | 요청 총괄, 모드 판정·분기, 모드별 처리(`chat/modes/*`) | `chat-orchestrator.ts`, `modes/workspace-agent.ts`, `session-context.ts` |
| `automaton/` | 20 | 슬래시 자동화 명령, OpenClaw 어댑터 | `tool-catalog.ts`, `adapter.ts` |
| `sessions/` | 11 | 대화 저장(SQLite) | `session-sqlite-store.ts` |
| `skills/` | 11 | 기본·회사·개인 스킬 선택, 시장조사·사이즈 파이프라인 | `skill-registry.ts`, `market-pipeline-runner.ts` |
| `browser/` | 10 | Playwright 브라우저, 보이는 브라우저 다리, URL 차단 | `browser-service.ts`, `url-guard.ts` |
| `scheduler/` | 9 | 개인 예약 작업 | 폴더 목록 확인 |
| `updates/` | 9 | 업데이트 피드, 조직 모듈, 작업 키트 카탈로그 | `work-kit-catalog-feed.ts` |
| `config/` | 8 | 배포 기본값, 프로필 | `deploy-defaults.ts`, `agent-profile-store.ts` |
| `ssh/` | 8 | SSH 서버 등록·실행 | `ssh-service.ts`, `ssh-profile-store.ts` |
| `security/` | 7 | 경로 차단, 작업 폴더 경계, 터미널 환경 | `path-guard.ts`, `dev-workspace-guard.ts` |
| `attachments/` | 7 | 첨부 추출(PDF·DOCX·영상 키프레임) | `attachment-service.ts` |
| `features/`, `models/`, `setup/`, `sidecars/`, `system/` | 각 5 | 조직 기능, 모델 등록, 최초 설치, 보조 프로세스, 업데이트 게이트 등 | `system/update-gate.ts` |
| `http/`, `image/`, `license/`, `media/` | 각 4 | API 맥락, 이미지 생성, 라이선스, 미디어 | — |
| `datasets/`, `documents/`, `inference/`, `runtime/` | 각 3 | 팀 데이터셋, 문서 공동편집, 로컬 모델(llama-server), 런타임 | `inference/local-chat.ts` |
| `projects/`, `router/`, `routes/`, `video/` | 각 2 | 프로젝트, 슬래시 라우팅·스킬 모드 타입, HTTP 라우팅, 영상 | `routes/dispatch.ts`, `router/types.ts` |
| `mcp/`, `memory/`, `research/`, `support/` | 각 1 | 내부 MCP 서버, 알잘딱 메모리, 심층 조사, 지원 | `memory/user-memory-store.ts` |

외부 라이브러리 import는 `@modelcontextprotocol/sdk`(9곳), `ssh2`(2), `mammoth`(1), `pdf-parse`(1)뿐이다.

### 2-2. 폴더 간 의존 상위 20건 (import 건수)

| 방향 | 건수 | 방향 | 건수 |
|---|---|---|---|
| agent → security | 27 | chat → automaton | 8 |
| agent → providers | 23 | routes → providers | 8 |
| **chat → agent** | 21 | updates → config | 7 |
| chat → providers | 12 | chat → config | 6 |
| routes → agent | 12 | routes → ssh | 6 |
| **agent → chat** | 11 | sessions → security | 6 |
| chat → skills | 11 | (root) → config / providers / scheduler | 각 5 |
| chat → browser | 5 | routes → security | 5 |
| ssh → security | 5 | — | — |

양방향 의존이 있는 쌍(확인된 사실): `chat ↔ agent`(21/11), `agent ↔ browser`(4/2), `agent ↔ sessions`(3/3), `agent ↔ ssh`(2/2), `chat ↔ (root)`(3/2), `chat ↔ providers`(12/1), `agent ↔ providers`(23/1), `inference ↔ chat`(1/1) 등. 순환 import 검사는 `npm run verify:agent-import-cycles`가 맡는다.

### 2-3. 셸 (`shell/CqrPa.Shell`)

| 파일 | 역할 |
|---|---|
| `ApiProcessHost.cs` | Node API 프로세스 실행·감시 |
| `MainWindow.xaml.cs` + `MainWindow.*.cs` 6개 | 창, WebView2, 브라우저 탭, 파일 드롭, 복구, 보이는 브라우저 자동화 |
| `UpdatePollingService.cs`, `UpdateService.cs`, `UpdateFeedVerifier.cs`, `UpdateProgressWindow.xaml.cs` | 코어 업데이트 확인·검증·적용 |
| `ShellHealthMonitor.cs`, `ShellProblems.cs`, `ShellStartupLog.cs`, `ShellDiagnosticsBundle.cs` | 상태 감시, 문제 기록, 시작 로그, 진단 묶음 |
| `SingleInstanceGuard.cs`, `WindowPlacementStore.cs`, `CqrPaths.cs` | 단일 실행, 창 위치, 경로 |

셸 설정 메모: 브라우저 단축키(`Ctrl+R` 새로고침 포함)는 `AreBrowserAcceleratorKeysEnabled = false`로 막혀 있다. 화면 빌드를 바꿨으면 앱을 다시 시작해야 반영된다.

### 2-4. 화면 (`ui/workspace/src`)

| 영역 | 대표 파일 |
|---|---|
| 상태 | `store/workspaceStore.ts` (대화 불러오기 `loadChatSession`, 우측 패널 `mode`, 문서 탭) |
| 채팅 | `components/ChatPane.tsx`, `MessageMarkdown.tsx`, `lib/chatHistoryNavigation.ts` |
| 우측 패널 | `components/MainWorkspaceContainer.tsx` (`mode`가 `objects`면 작업, `document`면 문서) |
| 문서 | `components/MarkdownDocument.tsx`, `RenderedMarkdownEditor.tsx`, `DocumentCollaborationPanel.tsx`, `DocumentPortability.tsx`, `MermaidBlock.tsx` |
| 빌드 설정 | `vite.config.ts` (`fastdomNoAmd` 플러그인: Monaco AMD 로더와 mermaid 충돌 방지) |
| 개발 패치 노트 | `data/developer-patch-notes.json` (사용자에게 보이는 변경마다 `development` 항목 필수, P0-14) |

---

## 3. 변경 유형별 진입점과 검증

| 바꾸려는 것 | 고칠 곳 | 같이 확인할 곳 | 최소 검증 |
|---|---|---|---|
| HTTP API 경로 추가·변경 | `core/src/routes/dispatch.ts` | `product-facts.json`(빌드가 재생성), 화면 `src/api/*` | `npm run build:smart` 후 `npm run sync:product-facts` 결과 커밋, 관련 `verify:*` |
| 대화 분기·모드 | `chat/chat-orchestrator.ts`, `chat/modes/*`, `chat/chat-request.ts` | `agent/`(양방향 의존), `router/types.ts` | `npm run verify:workspace-behavior`, `verify:session-execution-policy`, `verify:chat-run-race` |
| 에이전트 루프·도구 | `agent/agent-run-loop.ts`, `agent-run-step-loop.ts`, `agent-tool-definitions.ts`, `agent-tool-execute.ts` | `security/`, `providers/` | `npm run verify:agent` (묶음), `verify:agent-import-cycles` |
| 도구 승인·위험도 | `agent/tool-approval.ts`, `terminal-risk-policy.ts`, `approval-auto-review.ts` | `security/*` | `verify:ssh-approval`, `verify:git-terminal-tiers`, `verify:approval-auto-review` |
| 모델 전송·업체 | `providers/openai-compatible.ts`, `provider-wire-api.ts`, `responses-compatible.ts` | `models/`, `config/` | `verify:prompt-cache`, `verify:openai-reasoning-summary`, `verify:company-openrouter` |
| 대화 저장 | `sessions/session-sqlite-store.ts` | 화면 `workspaceStore.ts` | `npm run verify:session-durability` |
| 메모리 | `memory/user-memory-store.ts` | 화면 `UserMemoryPanel.tsx` | `verify:memory-preservation`, `verify:memory-manager-ui` |
| 스킬 등록 | `skills/skill-registry.ts`, `config/defaults/skills/manifest.json` | `modules/organization/skills` | `npm run verify:skills`, `verify:skill-packages` |
| 문서 화면 | `ui/.../MarkdownDocument.tsx`, `core/src/documents/` | `workspaceStore.ts` | `verify:documents`, `verify:rendered-document-ui`, `verify:ai-document-collaboration` + 앱에서 실제 클릭 |
| 셸 | `shell/CqrPa.Shell/*` | `ui-facts.json` | `npm run build` 후 앱 재시작해 확인 |
| 업데이트·설치 | `shell/.../Update*.cs`, `core/src/updates/`, `tools/publish*.mjs`, `tools/install/*` | `manifest.json`, `channels/stable.json` | `verify:updater`, `verify:update-stream-isolation`, `verify:installer-safety`, 최종 zip 루트 확인(P0-12) |
| 화면 공통 UI 교체 | 해당 컴포넌트 | `tools/release-critical-ui-journeys.json` | `npm run verify:release-critical-ui` (P0-13) |

**모든 구조 변경 공통:**
- 빌드: `npm run build:smart` (변경된 쪽만), 화면만이면 `npm --prefix ui/workspace run build`.
- 프롬프트 불변 확인: `npm run verify:system-prompt-snapshot`. 구조 변경에서 이 검사가 깨지면 프롬프트 결과가 바뀐 것이므로 되돌리거나 프롬프트 개선 작업으로 분리한다.
- 릴리즈 전: `npm run predeploy`, `npm run release:preflight` (클린 트리 필요).

> [!UNVERIFIED]
> - `npm run verify`(`tools/verify.mjs`)가 위 검사 중 무엇을 묶어 실행하는지는 이번에 읽지 않았다. 묶음 검사가 필요하면 `tools/verify.mjs`를 먼저 읽는다.
> - 표의 "최소 검증" 각 스크립트가 지금 통과하는지는 이번에 실행하지 않았다(`verify:system-prompt-snapshot`만 2026-12-02 통과 확인).

---

## 4. 요청·데이터 흐름

```mermaid
flowchart TD
  Req["POST chat stream"] --> Inlet["applyChatInletFilter"]
  Inlet --> Route["resolveRouting"]
  Route --> Special{"특수 모드"}
  Special -- 자동화 영상 시장조사 등 --> Mode_Handler["chat modes 처리기"]
  Special -- 아니오 --> Plane{"shouldEnterWorkspaceToolPlane"}
  Plane -- 폴더 연결 + agent plan --> Agent_Run["runWorkspaceCodeAgent"]
  Plane -- 그 외 --> Chat_Run["cloud chat · local chat"]
  Agent_Run --> Tools["도구 실행 · 승인"]
  Tools --> Evidence["Evidence Store · TODO"]
  Evidence --> Agent_Run
  Agent_Run --> Transport["openai compatible"]
  Chat_Run --> Transport
  Transport --> Model["LLM"]
  Agent_Run -.-> Save["sessions sqlite · turn context"]
  Chat_Run -.-> Save
```

| 단계 | 위치 (확인된 사실) |
|---|---|
| 입구 필터·라우팅 | `chat-orchestrator.ts` `handleStream`(800행대), `resolveRouting`(172~237행) |
| 에이전트/채팅 분기 | `chat-orchestrator.ts` 1013행 `shouldEnterWorkspaceToolPlane`, 판정 함수 `chat/modes/workspace-agent.ts:83` |
| 조직 스킬 | `org:*` 스킬은 폴더 연결과 상관없이 일반 채팅 경로 |
| 에이전트 루프 | `agent-run-loop.ts` → `agent-run-step-loop.ts`. 최대 걸음 `MAX_AGENT_STEPS = 100` |
| 도구 결과 보관 | `agent-evidence-store.ts`, `agent-todo-ledger.ts`, 재개용 `agent-continuation-snapshot.ts` |
| 전송 | `provider-wire-api.ts` `enforcedProviderWireApi`가 Responses / Anthropic Messages / Chat Completions 중 선택. 로컬 모델은 항상 Chat Completions |

---

## 5. 설정·저장소

### 5-1. 설정 층 (아래가 우선)

| 층 | 위치 | 내용 |
|---|---|---|
| 배포 기본값 | `core/config/defaults/` | `deploy-defaults.json`, `providers.json`, `routing.json`, `agent-runtime-facts.json`, `model-context-limits.json`, `optional-runtimes.json`, 기본 스킬 `skills/*.md` + `manifest.json` |
| 빌드 생성 사실 | `core/config/defaults/product-facts.json`, `ui-facts.json`, `agent-runtime-facts.json` | `sync:*` 스크립트가 생성. 손으로 고치지 않는다 |
| 조직 모듈 | `modules/organization/` (또는 `MY_AGENT_ORGANIZATION_MODULE_ROOT`) | 조직 스킬, `module.json`, 있으면 `deploy-overrides.json` |
| 환경 변수 | 프로세스 환경 `MY_AGENT_*`, `OPENCLAW_*` | 배포 기본값보다 우선 (`config/deploy-defaults.ts` `loadDeployDefaults`) |
| 사용자 설정 | `data/` 아래 | 사용자가 고른 모델·옵션 |

### 5-2. 사용자 데이터 (`data/`)

| 경로 | 내용 |
|---|---|
| `data/sessions/sessions.sqlite` | 대화·메시지, 매일 백업 7개 |
| `data/memory/user-memory.json` | 알잘딱 메모리 |
| `data/agent-turn-context/<sessionId>.json` | 에이전트 turn context (대화당 최근 80개) |
| `data/agent-checkpoints/` | `workspace_checkpoint` 파일 스냅샷 |
| `data/agent-plugins/` | 로컬 플러그인 |
| `data/organization-features/` | 조직 기능(Automaton 슬래시 등) |
| `data/outputs/` | 웹·브라우저·이미지·영상 산출물 |
| `data/logs/` | `shell-startup.log`, `agent-perf.jsonl` 등 |
| `data/webview-user-data/` | WebView2 저장소(localStorage 포함) |
| 그 밖 | `agent-constraints`, `agent-embeddings`, `agent-run-meta`, `evidence-runs`, `attachments`, `audit`, `backups`, `cache`, `config`, `models`, `profile`, `projects`, `runtime`, `scheduler`, `skills`, `vault` 등 (try `data/` 폴더 목록 기준, 각 용도는 이번에 확인하지 않음) |

### 5-3. 개발 환경 구분

| 위치 | 용도 |
|---|---|
| `C:\MY_FULL_AI\MY_CUSTOM_CODEX` (main) | 개발 기준. 변경은 여기에 커밋 |
| `.tmp\worktrees\cqr-pa-try` (try 브랜치) | 사용자가 실제로 쓰는 앱. main 커밋 후 "try 반영"으로 적용 |
| 루트 `data/sessions/sessions.sqlite` | 테스트용. 실사용 대화 DB는 try 아래 `data/` |

### 5-4. 배포 단위 (섞지 않는다)
1. 코어: `channels/stable.json` + `MYAgent.Updater`
2. 조직 모듈: 폴더 통째 교체
3. 작업 키트: 카탈로그 갱신

`ui/workspace/dist`, `core/dist`는 git에 올리지 않는다. 설치 zip(`tools/publish.mjs`)은 `docs`를 제외한다.

---

## 6. 구조 개선 후보 (추론, 각 항목은 착수 전 재확인 필요)

| 번호 | 후보 | 근거 데이터 | 착수 전 확인할 것 |
|---|---|---|---|
| S1 | `chat ↔ agent` 양방향 의존 정리 | chat→agent 21건, agent→chat 11건 | agent→chat 11건이 어떤 심볼인지 목록화. 공통 타입·헬퍼라면 별도 폴더로 이동 |
| S2 | `agent/` 폴더 분할 | 105개 파일, 전체의 약 3분의 1 | 이미 `agent/index/`가 있음. 도구(`agent-tool-*`), 실행 루프(`agent-run-*`), 증거(`agent-evidence-*`, `agent-todo-*`) 단위로 하위 폴더화 가능 여부 |
| S3 | 미사용 파일 정리 | `core/dist`에서 아무도 import하지 않는 23개(`agent-explain-fallback`, `chat/orchestrator-context`, `setup/optional-runtimes`, 타입 파일 10개 등). 원자료: `docs/prompt-management-analysis-supplement.md` 7-3 | `core/src`에 원본이 남아 있는지, `tools/*`·셸이 동적 경로로 부르지 않는지. 타입 파일은 `.d.ts` 용도일 수 있어 삭제 대상이 아님 |
| S4 | `dist`에만 남은 파일 | `agent/repo-map.js`, `agent/agent-embedding-index.js`가 미사용 목록에 있으나 원본은 `agent/index/`에도 있음 | 빌드가 옛 출력물을 지우지 않는지(`tools/build.mjs`) 확인. 맞다면 빌드 정리 문제 |
| S5 | `routes/dispatch.ts` 비대 | `routes`가 26개 폴더를 직접 import | 경로 그룹별 핸들러 분리 가능 여부. `product-facts.json` 생성 방식(`sync:product-facts`)이 파일 분리를 따라가는지 |
| S6 | `chat-orchestrator.ts` 비대 | 약 1,970행, `handle()`과 `handleStream()`에 분기 순서가 겹침 | 두 함수의 분기 순서를 표로 비교한 뒤 공통 판정 함수로 묶을 수 있는지. 프롬프트 결과가 바뀌면 안 됨(스냅샷 검사) |

> [!WARNING]
> S3·S4처럼 파일을 지우는 작업은 동적 import·외부 스크립트 호출을 검색으로 다 잡지 못한다. 지우기 전에 `npm run build:smart`, `npm run verify:agent`, 앱 실제 실행까지 확인한다.

---

## 7. 처음 읽는 순서
1. `AGENTS.md` — 제품 규칙(P0)과 경로
2. `core/src/chat/chat-orchestrator.ts`의 `handleStream` — 모든 대화 요청이 지나가는 곳
3. `core/src/chat/modes/workspace-agent.ts` — 에이전트 경로 판정·실행
4. `core/src/agent/agent-run-loop.ts` → `agent-run-step-loop.ts` — 에이전트 루프
5. `core/src/providers/provider-wire-api.ts` → `openai-compatible.ts` — 모델 호출
6. `core/src/routes/dispatch.ts` — HTTP 경로 전체
7. (프롬프트 작업일 때만) `docs/prompt-management-analysis.md`
