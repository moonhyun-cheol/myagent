# 프롬프트 관리 구조 분석 — 보완 조사 (7개 미확인 항목)

> [!SUMMARY]
> `docs/prompt-management-analysis.md` 5장에서 미확인으로 남긴 7개 항목을 다시 추적했다. 근거는 두 가지다. 하나는 REA `analyze_javascript_application`(대상 `core/dist`, 1차 18개 선택 분석 후 2차로 **전체 661개 분석**)이고, 다른 하나는 `core/src` 원본을 직접 읽고 검색한 결과다.
> - 채팅 분기 순서를 줄 단위로 확정했다.
> - 클라우드 전송은 Responses·Anthropic Messages·Chat Completions 3종으로 갈린다. 로컬 모델은 항상 Chat Completions를 쓴다.
> - 이전 턴 맥락·메모리·요약이 어디에 어떤 형식으로 저장되는지, 한도는 얼마인지 확인했다.
> - 레거시 문서 참조는 0건이 아니다. 도구 스크립트와 설치 UI에 남아 있다.
> - `MY_AGENT_BRAND_MANUAL_URL`은 이름과 달리 주소로 쓰이지 않고, 기능을 끄는 스위치로 동작한다.
> - **(정정)** 에이전트 system 프롬프트 스냅샷 테스트는 **있다**: `tools/dump-system-prompt.mjs`(npm `verify:system-prompt-snapshot`)와 `tools/prompt-snapshots/*.txt` 11개. 2026-12-02 `--check` 실행 통과. 일반 채팅·스킬·보조 호출은 대상 밖이다. 앞부분 안정성 검사(`verify-prompt-prefix-stability.mjs`)는 npm에 연결돼 있지 않고, 두 검사 모두 `tools/verify.mjs`·`release-preflight`에서 부르지 않는다.
> - `core/dist` JS 323개를 전부 훑었다. 프롬프트 모듈을 직접 불러 쓰는 일반 파일은 17개, 간접까지 포함하면 42개다. 문자열을 조립해 부르는 동적 import는 0건이다. 자기만의 시스템 프롬프트를 만드는 독립 진입점 3개도 그대로다.

## 0. 조사 범위와 방법

| 구분 | 내용 |
|---|---|
| 기준 트리 | main 작업 폴더 `C:\MY_FULL_AI\MY_CUSTOM_CODEX` (try worktree 아님) |
| REA | `mcp_rea_analyze_javascript_application` — `core/dist`, `format=directory`, 정적 파싱만 함(실행 없음). 루트 SHA-256 `a4ce4ba6…ad76`, `relevant_files=661`. 1차는 18개만 골라 분석했고, 2차는 `source_paths` 없이 **661개 전부** 분석했다(7장) |
| 전수 스크립트 | `core/dist` 679개 파일 목록 전체와 `.js` 323개의 import/require/`import()`를 Node 스크립트로 모두 추출해 의존 그래프를 만듦(7장) |
| 원본 확인 | 해당 줄을 `read_file`로 직접 읽음. 전수 검색은 PowerShell `Select-String` |
| 하지 않은 것 | 앱 실행, 실제 LLM 요청 캡처, 런타임 계측 |

> [!INFERENCE] 추론 전제
> - 근거: `core/src`와 `core/dist`는 같은 빌드에서 나왔다. 빌드 산출물 파일명이 원본과 1:1로 대응한다. 그래서 사실 확인은 대부분 `core/src` 원본으로 하고, 파일 사이 연결은 `core/dist`로 확인했다.
> - 범위: "호출되지 않는다"는 결론은 **문자열 검색 기준**이다. 동적 import나 문자열을 조립해 만든 모듈 이름은 검색에 잡히지 않을 수 있다. 그래서 이런 결론은 모두 "검색 기준 0건"으로 적었다.

---

## 1. 채팅 총괄부 분기 순서 (`core/src/chat/chat-orchestrator.ts`, 1,968줄)

### 1-1. 확인된 사실 — `handle()` → `handleResolved()` (스트리밍 아님)

| 순서 | 줄 | 코드 | 결과 |
|---|---|---|---|
| 1 | 458 | `applyChatInletFilter()` | 차단 대상이면 `model: 'filter/inlet'`으로 즉시 응답 |
| 2 | 472 | `normalizeMode(req.mode)` | 명시 모드 확정. 옛 모드는 `chat-request.ts`에서 변환(`web_landing`→`web_dev`, `prompt_master`→`null`) |
| 3 | 483 → 172~237 | `resolveRouting()` | 명시 모드 → `//` 이스케이프(=chat) → `matchMarketResearchSlash` → `resolveSlashRoute` → `shouldAutoRouteSizeGuide` → 기본 `chat` 순서로 확인 |
| 4 | 490 | `shouldUseWorkspaceAgentRuntime()` | 폴더가 연결되어 있고 모드가 `chat`·`web_dev`·`code_agent`·`user:*` 중 하나일 때만 true (`workspace-agent.ts:62`) |
| 5 | 497 | `web_dev`인데 폴더가 없음 | `chat`으로 바꿈 |
| 6 | 500~ | `normalizeExecutionPolicy` → `resolveChatModelAsync` → 사용자 메시지 저장 | |
| 7 | 522 | `automaton_direct` | 채팅 모델을 부르지 않음 |
| 8 | 557~572 | 영상 모델, `org:market_research` | 전용 처리 |
| 9 | 586 / 598 / 615 | `deep_research`, `image_gen`, `browser_automation`·`browser_agent`·`web_crawl` | 각자의 `handle*Mode()`로 처리 |
| 10 | 656 → 661 | `shouldEnterWorkspaceToolPlane()` → `runWorkspaceCodeAgent()` | **에이전트 경로로 들어감** |
| 11 | 704~713 | `resolveLlmSkillMode` → `appendBrandManualIfNeeded(resolveSkillSystemPrompt(skillMode, this.cqrRoot))` | **일반 채팅 경로.** `workspaceRoot` 옵션을 넘기지 않음 |
| 12 | 714~760 | 첨부 맥락 → `buildWorkspaceContext` → 이력(`org:*`이면 같은 모드 이력만) → `prependModelSwitchContext` | |
| 13 | 762 → 1747 | `runChatModel()` | `provider`이면 `cloudChat.complete`, `local`이면 `localChat.complete`, 둘 다 아니면 stub 문구 |

`shouldEnterWorkspaceToolPlane`(`workspace-agent.ts:83`)은 이렇게 판정한다.
- 폴더가 연결되어 있으면 `workspace_behavior !== 'ask'`일 때 에이전트 경로로 간다(`agent-runtime-facts.ts:127`).
- 폴더가 없으면 모드가 `chat`·`code_agent`이고 `workspace_behavior === 'agent'`일 때만 웹 전용 에이전트로 간다(`shouldUseWebOnlyAgentRuntime`, `workspace-agent.ts:98`).
- `resolveWorkspaceBehavior`는 값이 없으면 `'agent'`로 본다(`execution-policy.ts:31`).

### 1-2. 확인된 사실 — `handleStream()` (화면에서 실제로 쓰는 경로)

| 줄 | 단계 |
|---|---|
| 808 | inlet 필터 |
| 823 / 834 | 모드 정규화, `resolveRouting` |
| 841 / 848 | 에이전트 사용 가능 여부 판정, `web_dev`를 `chat`으로 낮춤 |
| 860 | `automaton_direct` |
| 945 | 영상 생성 |
| 975~1004 | `org:market_research`. 파이프라인이 답을 만들지 못하면 사용자 메시지는 저장된 상태로 두고 스킬 스트림으로 내려감(`userAlreadyAppended`) |
| 1013 → 1059 | 도구 실행 경로 → `runWorkspaceCodeAgent` |
| 1480 | `streamable = mode === 'chat' \|\| isStreamableLlmSkillMode(mode)` |
| 1482~ | 스트리밍할 수 없는 모드(deep research, 이미지 등)는 `this.handle()`을 불러 결과를 한 번에 보냄 |
| 1513 | 모델 결정 |
| 1558~1560 | 스킬 프롬프트 + 브랜드 매뉴얼. 여기도 `workspaceRoot`를 넘기지 않음 |
| 1615 / 1677 / 1706 | `cloudChat.completeStream` / `localChat.completeStream` / stub |

```mermaid
flowchart TD
  IN["handleStream 808"] --> RT["resolveRouting 834"]
  RT --> SP{"특수 모드?"}
  SP -- 예 --> SPX["automaton·영상·시장조사 860~1004"]
  SP -- 아니오 --> TP{"shouldEnterWorkspaceToolPlane 1013"}
  TP -- 예 --> AG["runWorkspaceCodeAgent 1059"]
  TP -- 아니오 --> ST{"streamable 1480"}
  ST -- 아니오 --> HD["this.handle 일괄 응답"]
  ST -- 예 --> SK["resolveSkillSystemPrompt 1560"]
  SK ==> CL["cloudChat.completeStream 1619"]
  SK ==> LC["localChat.completeStream 1678"]
  classDef prompt fill:#ffe8cc,stroke:#d9480f,stroke-width:2px;
  class SK,AG prompt
```

### 1-3. 추론된 해석
- `org:*` 모드는 1-1의 4번 조건을 만족하지 않는다. 그래서 폴더가 연결되어 있어도 **항상 일반 채팅 경로**로 간다. 원래 보고서의 C8(조직 스킬) 설명과 같다.
- 원래 보고서 K1(일반 채팅 경로는 `workspaceRoot`를 넘기지 않음)은 한 곳만의 문제가 아니다. 스트리밍 아님 경로 712행과 스트리밍 경로 1560행 **두 곳 모두** 해당한다.

---

## 2. 외부 통신 분기와 로컬 모델 조립

### 2-1. 확인된 사실 — 전송 방식(wire) 결정 (`core/src/providers/provider-wire-api.ts`)

`enforcedProviderWireApi(def, modelId)`는 아래 순서로 판정한다.

| 순서 | 조건 | 결과 |
|---|---|---|
| 1 | `def.id === 'openai'` | `responses` |
| 2 | `def.id === 'anthropic'` | `messages` |
| 3 | `def.id === 'custom'` | `responses` |
| 4 | `def.compatibility === 'anthropic'` | `messages` |
| 5 | `def.compatibility === 'openai'` | 강제하지 않음(설정값을 씀) |
| 6 | GPT·o 계열 모델명이거나 주소가 `api.openai.com` | `responses` |
| 7 | claude 모델명이거나 주소가 `api.anthropic.com` | `messages` |
| 8 | 기본 제공 정의에 `def.wire_api`가 있음 | 그 값 |
| 마지막 | 위에 모두 해당 없음 | `determineProviderWireApi`의 기본값 `chat_completions` |

### 2-2. 확인된 사실 — 클라우드 조립 (`core/src/providers/cloud-chat.ts`)
1. `buildMessages()`(69~99행)는 시스템 메시지를 **1개**로 만든다. `defaultChatSystemInstruction()`, 스킬 프롬프트, `workspaceSystemInstruction()`(`hasWorkspaceContext`일 때만)을 `\n\n`으로 이어 붙인다. 그 뒤에 이전 대화(user·assistant만)를 넣는다. 마지막 user 메시지는 `wrapUserMessageWithContext(message, ctx)`로 감싸고, 이미지는 `image_url` 조각으로 붙인다.
2. `chatCompletion()`(`openai-compatible.ts:487`)은 보내기 전에 `compilePromptContext()`(`prompt-context-cache.ts:129`)를 거친다. 여기서 여러 system 메시지를 하나의 안정된 앞부분으로 합치고 중복을 지운다. 로컬 앞부분 캐시는 최대 128개다. system이 아닌 메시지는 한 글자도 바꾸지 않는다.
3. 전송 방식별 차이:
   - **Responses** (`responses-compatible.ts`)
     - `system`과 `ephemeral` 메시지를 `instructions` 필드로 옮긴다(335~385행).
     - Claude 모델이면 최상위에 `cache_control: ephemeral`을 붙인다(65행).
     - `cloud-chat.ts:43`의 `responsesOptions`는 이전 응답을 이어 쓸 때 `openai`이면 `provider_state`, 다른 게이트웨이이면 `client_replay` 방식을 쓴다.
   - **Anthropic Messages** (`anthropic-messages.ts`): system 메시지를 하나의 `system` 문자열로 합친다(80~111행). `promptCacheMode !== 'off'`이면 `cache_control`을 붙인다(144행).
   - **Chat Completions**: system 메시지를 그대로 보낸다.

### 2-3. 확인된 사실 — 로컬 모델 (`core/src/inference/local-chat.ts`)
- `LocalChatService.buildMessages()`는 클라우드와 **똑같은 3조각** 시스템 메시지를 만든다. 다만 이미지 첨부는 넘기지 않는다.
- `getLocalLlamaRuntime(cqrRoot).ensureServer(modelPath)`로 llama-server를 띄운 뒤 `chatCompletion(server.baseUrl, 'local', 'local', messages)`를 부른다. 이때 `wireApi`를 넘기지 않으므로 **항상 Chat Completions로 보낸다.** `compilePromptContext`는 클라우드와 똑같이 거친다.
- 실행 파일이 없으면 `LLAMA_BINARY_MISSING` 오류가 난다. 사용자에게는 "`runtime/llama-cpp/llama-server.exe`가 없다"는 안내 문구로 바뀌어 보인다(`chat-orchestrator.ts` 1780~1794행).

### 2-4. 추론된 해석
- 로컬 모델 경로에도 `workspaceSystemInstruction()`이 들어간다. 그래서 원래 보고서 K2(도구를 주지 않으면서 `write_file`을 쓰라고 안내함)가 로컬 모델에서도 똑같이 생긴다.

---

## 3. 내부 저장 형식

| 대상 | 저장 위치 | 형식 | 한도 | 근거 |
|---|---|---|---|---|
| 이전 턴 맥락 기록 | `data/agent-turn-context/<sessionId>.json` | `{ version: 1, entries: [{ key, context, user?, at }] }`. `key`는 `<직전 메시지 시각 또는 start>` + `\|` + 사용자 글 sha256 앞 24자 | 최근 80개만 남김. `context`가 48,000자를 넘으면 저장하지 않음. 임시 파일에 쓴 뒤 이름을 바꿔 저장 | `agent/agent-turn-context-store.ts`의 `MAX_ENTRIES`, `MAX_REPLAY_CONTEXT_CHARS`, `turnContextKey` |
| 대화 본문 | `<sessionsDir>/sessions.sqlite` | 테이블 `sessions(id, body)`, `messages`, `legacy_imports`, `assistant_drafts`, `responses_states` | 매일 `backups/sessions-<label>.sqlite`로 백업하고, 7개를 넘으면 오래된 것부터 지움 | `sessions/session-sqlite-store.ts` 84·102~114·174~180행, `session-store.ts:103` |
| 사용자 메모리(알잘딱) | `data/memory/user-memory.json` | `{ version, entries: MemoryEntry[] }`. 범위(scope)는 global·project·session, 상태(status)는 active·pending·rejected, 보관 여부는 `archived_at` | 항목당 500자, 범위당 100개 | `memory/user-memory-store.ts` 68~73·97행 |
| 메모리를 프롬프트로 바꾼 결과 | 저장하지 않음(요청할 때마다 새로 만듦) | 머리말 2줄(`## 사용자 메모리 (알잘딱)`과 안내 문장), 섹션마다 제목 1줄과 `- 내용` 줄들, 넘치면 `- (분량 제한으로 N개 생략)` 줄 | 섹션당 최대 20개·1,400자, 전체 3,200자. 고를 때는 구체적인 위치를 먼저 고르고, 보여 줄 때는 전역 → 구체 순서로 정렬 | `formatForPrompt()` 516~596행 |
| 자동 메모리 수집 | — | `autoCapture()`가 항상 `null`을 돌려줌 | — | 512~514행 |
| 대화 요약 | 요약을 받는 새 세션(`replaceWithSummary`). 새 세션을 만들지 않으면 요약문만 돌려줌 | 원본 메시지를 `사용자: …` / `어시스턴트: …` 형식으로 바꿔 빈 줄을 사이에 두고 이어 붙임 | 원본은 **뒤쪽 60,000자**만 씀. 요약 결과의 길이 제한은 코드에 없음 | `routes/dispatch.ts` 3382~3433행 `POST /sessions/:id/summary` |

> [!FACT]
> - 요약은 사용자가 요청할 때(`POST /sessions/:id/summary`)만 실행된다. 폴더가 연결되지 않은 임시 세션에서 `mode: 'chat'`으로 `orchestrator.handle()`을 부르므로 에이전트 경로를 타지 않는다.
> - 모델이 제안한 메모리는 `pending` 상태로 저장된다. 사용자가 승인해야 프롬프트에 들어간다(`isPromptEligible`).

> [!UNVERIFIED]
> - 정해진 턴 수가 지나면 자동으로 요약하는 기능은 `core/src`에서 `summar*`로 검색해도 나오지 않았다(검색 기준 0건).
> - 요약 결과가 실제로 몇 줄이 되는지는 모델 답에 달려 있어 정적 분석으로는 알 수 없다.

---

## 4. 레거시 문서·오버레이 참조 여부

> [!NOTE] 정정 기록
> 이전 판은 여기서 "쉬운 해설 문서 375행의 0건 문장이 틀렸다"고 썼다. 다시 읽어 보니 그 행은 "0곳인지 여부"를 묻는 **미확인 항목**이었고 0건이라고 단정하지 않았다. 그 경고는 잘못이었다. 쉬운 해설 문서는 이 장의 결과(참조가 남아 있음)로 갱신했다.

### 4-1. 확인된 사실 — 파일이 아직 남아 있음
`core/config/defaults/skills/` 폴더에 다음 5개 파일이 남아 있다. 예전 스테이지 산출물인 `deploy/output/delta-stage/update-payload.json`(147~177행, 1972~2002행)에도 같은 파일들이 들어 있다.
- `prompt-master-core.md`, `prompt-master-patterns.md`, `prompt-master-templates.md`
- `web-landing-context.md`, `web-landing-page.md`

### 4-2. 확인된 사실 — 참조하는 곳 (main 기준. `node_modules`·`deploy/output`·`.my_agent_remote` 제외)

| 분류 | 위치 | 내용 |
|---|---|---|
| 실행 코드(옛 이름 변환) | `core/src/chat/chat-request.ts` 16~17·37~38 | `web_landing`→`web_dev`, `prompt_master`→`chat`/`null` |
| 실행 코드(타입) | `core/src/router/types.ts` 9~10·19 | `SKILL_CHAT_MODES`에 `web_landing`, `prompt_master`가 아직 있음 |
| 실행 코드(라이선스) | `core/src/routes/dispatch.ts` 3606·3636 | 모드가 `web_landing`이면 `web_dev` 기능 사용 권한을 확인 |
| 실행 코드(모델 큐레이션) | `core/src/providers/remote-model-curate.ts` 397~398 | 모드 목록에 포함 |
| 실행 코드(현재 사용 중) | `core/src/skills/skill-routing-augment.ts:2` | `web-landing-bundle.ts`의 `WEB_DEV_PRODUCT_UI_HINT`를 씀. 파일 이름만 옛것이고 내용은 현재 기능 |
| 설치 UI | `tools/install/install-ui.ps1` 204~205 | 설치 체크리스트에 `web_landing`, `prompt_master` 항목이 있음 |
| 동기화 스크립트 | `tools/sync-prompt-master.mjs` 80~107 | 외부 저장소에서 받아 `prompt-master-*.md`를 다시 만듦. 안내 문구에 나오는 `prompt-master-target.ts`는 **존재하지 않음** |
| 내보내기 | `tools/personal-pack-export.mjs` 139~140 | `prompt-master-templates.md`, `-patterns.md`를 내보냄 |
| 검증 | `tools/verify-skills.mjs` 4·17·32~33·73·75 | 두 모드가 없어졌는지 확인(제거 확인용) |
| 검증 | `tools/verify-organization-module.mjs` 101·115·212 | 시험용 데이터에 `overlays.web_landing`을 만들고 `getSkillSystemPrompt('web_landing')`을 부름 |
| 기타 | `tools/sync-automaton-tools.mjs` 17~18, `tools/lab/*` 여러 곳 | 모드 이름 목록, 실험 시나리오 |

### 4-3. 확인된 사실 — `overlayBrandFiles`
- 정의는 `core/src/skills/organization-skill-store.ts:84` 한 곳뿐이다. `core/src`와 `tools`에서 이 함수를 부르는 곳은 **검색 기준 0건**이다.
- 함수는 쓰이지 않지만 데이터는 남아 있다. `modules/organization/skills/manifest.json`에 `overlays.web_landing.brand_files = ["brand/web-landing-context.md"]`가 있다.

### 4-4. 추론된 해석
- `install-ui.ps1`은 이미 없어진 모드를 설치 항목으로 계속 보여 줄 수 있다. 실제 설치 화면은 확인하지 않았다.
- `verify-organization-module.mjs` 212행이 `web_landing` 프롬프트가 나온다고 기대한다면 지금 코드와 맞지 않을 수 있다. 이 검증은 실행해 보지 않았다.

---

## 5. 배포 기본값과 환경 변수

### 5-1. 확인된 사실 — `core/config/defaults/deploy-defaults.json` 현재 값

| 키 | 값 |
|---|---|
| `openrouter_base_url` | `https://openrouter.ai/api/v1` |
| `openrouter_default_model`, `activation_server_url`, `activation_token`, `openclaw_adapter_base_url`, `openclaw_adapter_token`, `openclaw_gate_signing_private_key` | 빈 문자열 |
| `openclaw_actor_id` / `openclaw_fallback_local` / `web_search_auto` | `my-agent` / `false` / `false` |
| 가격 기준(USD, 토큰 100만 개당) | premium 입력 4·출력 20, ultra 입력 8·출력 40 |
| `organization_module_feed_url` | `https://git.minyoungcorp.com/ins78516/myagent-org/raw/branch/main/channels/beta.json` |
| `work_kit_catalog_feed_url` | `…/channels/work-kits.json` (같은 저장소) |
| `organization_release_mirrors` | `gitea`(git.minyoungcorp.com) 먼저, 그다음 `github`(moonhyun-cheol/myagent-org) |
| `audit_ship` | `enabled: false`, `endpoint: ""` |
| `brand_manual_url` | **키 없음** |

### 5-2. 확인된 사실 — 우선순위 (`core/src/config/deploy-defaults.ts`의 `loadDeployDefaults`)
아래로 갈수록 우선한다.
1. **파일:** `core/config/defaults/deploy-defaults.json`을 먼저 읽고, 없으면 `core/dist/config/defaults/deploy-defaults.json`을 읽는다. JSON을 읽다 실패하면 `{}`로 본다.
2. **조직 덮어쓰기:** `deploy-overrides.json`을 찾는다(`organization-deploy-overrides.ts`). 찾는 위치는 `MY_AGENT_ORGANIZATION_MODULE_ROOT`가 가리키는 경로(실제로 있을 때)이고, 그 값이 없으면 `modules/organization`이다. 지금 main에는 이 파일이 **없다**.
3. **환경 변수:** 가장 우선한다.

| 환경 변수 | 덮어쓰는 키 | 동작 |
|---|---|---|
| `MY_AGENT_ACTIVATION_SERVER_URL` | `activation_server_url` | 값이 `0`·`off`·`none`·`false`·`disabled`이거나 비어 있으면 키를 **지움** |
| `MY_AGENT_ACTIVATION_TOKEN` | `activation_token` | |
| `OPENCLAW_ADAPTER_BASE_URL` | `openclaw_adapter_base_url` | |
| `OPENCLAW_ADAPTER_TOKEN` → `MAIN_API_TOKEN` → `MANAGER_API_TOKEN` | `openclaw_adapter_token` | 왼쪽부터 값이 있는 것을 씀 |
| `GATE_CONTEXT_SIGNING_PRIVATE_KEY` | `openclaw_gate_signing_private_key` | |
| `MY_AGENT_ORGANIZATION_MODULE_FEED_URL` | `organization_module_feed_url` | |
| `MY_AGENT_WORK_KIT_CATALOG_FEED_URL` | `work_kit_catalog_feed_url` | |

### 5-3. 확인된 사실 — 프롬프트와 관련된 환경 변수

| 환경 변수 | 위치 | 동작 |
|---|---|---|
| `MY_AGENT_BRAND_MANUAL_URL` | `brand-manual-context.ts:60` | 이 변수가 **설정되어 있기만 하면** 조직 `module.json`의 `brand_manual_url`을 건너뛰고 `deploy.brand_manual_url`만 쓴다. 변수에 넣은 값은 주소로 쓰이지 않는다. 그런데 `deploy-defaults.json`에는 `brand_manual_url` 키가 없으므로, 결과적으로 매뉴얼이 붙지 않는다. `tools/verify-brand-manual-context.mjs:82`도 이 변수를 `'off'`로 설정해 쓴다 |
| `MY_AGENT_RESPONSES_CACHE_HINT` | `responses-compatible.ts:54` | Responses 캐시 힌트 |
| `MY_AGENT_RESPONSES_SESSION_PIN` | `responses-compatible.ts:92` | 값이 `0`·`off`·`false`·`no`이면 OpenRouter 세션 고정을 끔 |

브랜드 매뉴얼을 받아 올 때는 캐시 5분, 시간 제한 15초, 최대 100,000자다. 받아 오기에 실패하면 직전 캐시를 쓰고, 캐시도 없으면 매뉴얼 없이 진행한다(`brand-manual-context.ts` 5~7·99~102행).

> [!INFERENCE] 추론 전제
> - 근거: 변수 이름은 주소(URL)를 뜻하는데 실제 동작은 끄는 스위치다. 검증 스크립트도 이 변수에 `'off'`를 넣는다.
> - 해석: 이 변수는 테스트나 오프라인 실행에서 매뉴얼을 **끄는 스위치**로 쓰이고 있다. 운영자가 이름만 보고 주소를 넣으면 오히려 매뉴얼이 꺼진다. 이름을 바꾸거나 설명 주석을 다는 정리가 필요하다.

---

## 6. 기존 테스트 자산

### 6-1. 확인된 사실
- `core/`와 `ui/`에는 `test`·`tests`·`__tests__`·`__snapshots__` 폴더가 없다. 이런 이름의 폴더는 `modules/organization/market_research/cqr_product_pipeline/tests`(Python)와 `tools/fixtures` 등에만 있다. 단, 프롬프트 스냅샷은 폴더 이름 규칙을 따르지 않고 `tools/prompt-snapshots/`에 있다(이전 판은 이 폴더를 놓쳤다).
- `*.spec.*` 파일은 3개뿐이고, 모두 `tools/e2e` 아래(`api-smoke`, `skill-status`, `ui-smoke`)에 있다. 화면과 API가 기본적으로 동작하는지 보는 테스트다. `.snap` 파일과 `toMatchSnapshot` 호출은 0건이다.
- `tools/verify-*.mjs`는 197개다. 이 중 프롬프트와 직접 관련된 것은 아래와 같다.

| 스크립트 | 검사 내용 | `package.json` 연결 |
|---|---|---|
| `dump-system-prompt.mjs` | 에이전트 system 메시지를 런타임 순서(`buildAgentMessages` → Autopilot → TODO → 폴더 잠금 → Plan/Debug 노트)로 만들고 `compilePromptContext`로 합친 뒤 `tools/prompt-snapshots/*.txt` 11개와 비교. 작업 루트·도구 목록·제품 메모리·Debug 주소는 자리표시로 바꿈. 스킬·브랜드·잠금 제약·백그라운드 노트·user 맥락·도구 정의는 대상 밖(파일 주석). 2026-11-24 커밋 `e404903` | `verify:system-prompt-snapshot`(`dump:system-prompt`는 갱신용). `tools/verify.mjs`·`release-preflight`·`predeploy` 연결 0건 |
| `verify-prompt-prefix-stability.mjs` | 사용자 요청이 달라도 에이전트 system 앞부분이 **한 글자도 달라지지 않는지**, 폴더 정보가 turn context로 옮겨졌는지 | **없음**(`package.json`, `tools/verify.mjs` 검색 0건) |
| `verify-prompt-cleanup.mjs` | 지운 옛 system 문구(`codingTaxSystemLines` 등)가 다시 들어오지 않는지 | `verify:prompt-cleanup` |
| `verify-context-assembler.mjs` | Context Assembler | `verify:context-assembler` |
| `verify-prompt-cache.mjs` | `compilePromptContext` 등 앞부분 캐시 | `verify:prompt-cache` (21행) |
| `verify-skills.mjs` | 스킬 정의, 옛 모드 제거 여부 | `verify:skills` |
| `verify-brand-manual-context.mjs` | 브랜드 매뉴얼을 붙이는 조건 | 확인하지 않음 |
| `verify-model-switch-notice.mjs` | `cloud-chat`·`local-chat`·`chat-context`를 불러 모델 전환 안내 확인 | 확인하지 않음 |
| `verify-harness-goldens.mjs` | 이름과 달리 체크리스트·경로 차단 규칙을 고정해 두는 테스트. 프롬프트 테스트가 아님 | `verify:harness-goldens` |

### 6-2. 추론된 해석
- 원래 보고서 4장 P0의 "상황별 완성본 스냅샷"은 **에이전트 system 부분(C1~C4 일부)만 이미 있다.** 일반 채팅(C6~C9), 보조 호출(C10~C11), 스킬·브랜드·user 맥락은 없다. 그래서 P0는 새로 만들기가 아니라 기존 `dump-system-prompt.mjs` 확장이다.
- 두 검사가 `tools/verify.mjs`·`release-preflight`에 연결되어 있지 않으므로, 릴리즈 전 점검에서 자동으로 돌지 않을 가능성이 크다. CI 등 다른 실행 경로는 확인하지 않았다.

---

## 7. 나머지 빌드 파일과의 연관성

> [!WARNING]
> 처음 작성할 때는 REA에 18개만 골라 넣고 나머지 643개를 미확인으로 남겼다. 이 장은 **전체 파일을 다시 분석한 결과**로 새로 썼다. 예전 7-2 표의 "21개"는 프롬프트 모듈끼리 서로 부르는 경우(`skill-registry` 등)까지 섞어 센 숫자라 틀렸다. 아래 숫자가 맞다.

### 7-1. 확인된 사실 — 전체 분석 범위
- 현재 `core/dist`에는 **679개** 파일이 있다. `.js` 323개, `.d.ts` 323개, 기타 33개(`.json` 15, `.md` 12, `.pem` 3, `.example` 3)다.
- **REA 전체 분석(2차):** `relevant_files=661`, `parsed_javascript_files=646`(`.js` 323 + `.d.ts` 323), `skipped_javascript_files=0`, `parse_failures=0`, `findings=5531`. 즉 **모든 JS 파일을 빠짐없이 파싱했다.**
  - 단, REA는 일부 파일(`main.js`, `inference/local-chat.js`, `license/*` 등)의 관계 펼치기가 결과 용량을 넘었다고 표시했다(`graph.coverage.status is partial`). 해당 파일의 정적 사실은 파일 노드에 남아 있지만, 파일 사이 연결 목록은 REA 결과만으로 완결되지 않는다.
- **그래서 파일 사이 연결은 전수 스크립트로 따로 확정했다.** `.js` 323개 전부에서 `import … from`, `export … from`, `import '…'`, `require('…')`, `import(…)`를 뽑았다.
  - 상대 경로 연결 중 **실제 파일이 없는 대상: 0건**
  - 인자가 문자열 상수가 아닌 동적 `import(…)`: **0건** → 문자열을 조립해 모듈을 부르는 숨은 연결은 없다.
- `.md` 12개는 `core/dist/config/defaults/skills/`에 들어 있는 복사본이다. 그런데 `chat-skill-flow.ts`의 `skillsDefaultsDir()`는 원본인 `../../config/defaults/skills`(`core/config/defaults/skills`)를 먼저 찾고, 없을 때만 dist 복사본인 `../config/defaults/skills`를 쓴다. 배포 기본값 파일도 같은 순서로 찾는다.

### 7-2. 확인된 사실 — 프롬프트 모듈을 불러 쓰는 파일 (전수)
대상 프롬프트 모듈 14개: `chat/chat-context`, `skills/chat-skill-flow`, `chat/session-context`, `agent/agent-context-assembler`, `agent/agent-run-helpers`, `providers/brand-manual-context`, `memory/user-memory-store`, `agent/agent-product-memory`, `skills/skill-registry`, `skills/organization-skill-store`, `skills/skill-routing-augment`, `providers/prompt-context-cache`, `agent/agent-locked-constraints`, `agent/agent-turn-context-store`. (`chat-skill-flow`는 `chat/`이 아니라 `skills/` 폴더에 있다.)

**직접 불러 쓰는 일반 파일 17개** (프롬프트 모듈 자신 제외):

| 구역 | 파일 | 원래 보고서 핵심 10개 |
|---|---|---|
| 시작·API | `api-server.js`, `routes/dispatch.js` | 아니오 |
| 채팅 | `chat/chat-orchestrator.js`, `chat/chat-request.js`, `chat/modes/workspace-agent.js` | orchestrator·workspace-agent만 예 |
| 모델 호출 | `providers/cloud-chat.js`, `providers/openai-compatible.js`, `inference/local-chat.js` | cloud-chat·local-chat만 예 |
| 에이전트 | `agent/agent-run-loop.js`, `agent/agent-run-step-loop.js`, `agent/agent-failure-plane.js`, `agent/code-agent.js`, `agent/agent-multimodal.js`, `agent/agent-tool-execute.js` | agent-run-loop만 예 |
| 세션 | `sessions/plan-build-handoff.js` | 아니오 |
| 스킬 기능 | `skills/market-pipeline-capability.js`, `skills/size-guide-capability.js` | 아니오 |

- **간접까지 포함한 수:** 프롬프트 모듈을 거슬러 올라가며 부르는 파일을 모두 모으면 **42개**다. 이 42개에는 프롬프트 모듈끼리 서로 부르는 경우도 들어 있다.
- **연결이 전혀 없는 파일:** 나머지 `.js` 272개는 어떤 경로로도 프롬프트 모듈을 부르지 않는다.

**모듈별 호출자 (REA 3차 추적으로 확인):** REA `trace_application_feature`(incoming)를 14개 모듈에 각각 돌렸다. 그런데 `skill-registry`, `skill-routing-augment`, `prompt-context-cache` 등은 REA가 관계 펼치기를 못 한 파일(`application_projection_failure`)이라 trace 결과에 호출자가 0개로 나왔다. 그래서 REA 증거 묶음 전체(`export_evidence_bundle`, 309MB)를 내보내, ① 펼쳐진 파일의 `imports` 관계 879개와 ② 펼치지 못한 파일 126개에 남아 있는 정적 사실(`static_analysis.references`)을 합쳐 호출자를 다시 뽑았다. 결과의 직접 호출 파일 수(17개)와 루트 파일 수(28개)는 앞의 스크립트 결과와 같다.

| 프롬프트 모듈 | 직접 부르는 파일 |
|---|---|
| `chat/chat-context` | `agent/agent-multimodal`, `inference/local-chat`, `providers/cloud-chat` |
| `skills/chat-skill-flow` | `chat/chat-orchestrator`, `chat/modes/workspace-agent`, `chat/session-context` |
| `chat/session-context` | `api-server`, `chat/chat-orchestrator`, `chat/modes/workspace-agent`, `routes/dispatch` |
| `agent/agent-context-assembler` | `agent/agent-run-helpers`, `agent/agent-run-loop`, `agent/agent-run-step-loop` |
| `agent/agent-run-helpers` | `agent/agent-failure-plane`, `agent/agent-run-loop`, `agent/agent-run-step-loop`, `agent/code-agent` |
| `providers/brand-manual-context` | `chat/chat-orchestrator`, `chat/modes/workspace-agent` |
| `memory/user-memory-store` | `agent/agent-tool-execute`, `chat/session-context`, `routes/dispatch` |
| `agent/agent-product-memory` | `agent/agent-run-loop`, `chat/modes/workspace-agent`, `skills/chat-skill-flow` |
| `skills/skill-registry` | `routes/dispatch`, `skills/chat-skill-flow` |
| `skills/organization-skill-store` | `chat/chat-orchestrator`, `chat/chat-request`, `skills/chat-skill-flow`, `skills/market-pipeline-capability`, `skills/size-guide-capability`, `skills/skill-registry` |
| `skills/skill-routing-augment` | `skills/chat-skill-flow` |
| `providers/prompt-context-cache` | `providers/openai-compatible` |
| `agent/agent-locked-constraints` | `agent/agent-run-loop`, `chat/modes/workspace-agent`, `sessions/plan-build-handoff` |
| `agent/agent-turn-context-store` | `agent/agent-run-helpers`, `agent/agent-run-loop` |

- REA가 기록한 동적 `import()` 5건은 모두 문자열 상수다: `providers/openai-compatible → ./model-context-limits.js`, `routes/dispatch → ../agent/tool-execution-cancel.js`, `routes/dispatch → ../sessions/plan-build-handoff.js`(2건), `ssh/ssh-service`·`ssh/ssh-app-keys → ssh2`. 이 중 프롬프트 모듈로 가는 것은 `plan-build-handoff`(→ `agent-locked-constraints`)뿐이다.
- 문자열이 아닌 참조는 1건이다: `sessions/session-sqlite-store.js`의 `new Worker(BACKUP_WORKER_SOURCE, { eval: true })`. 내장 문자열 코드로 DB 백업용 워커를 띄우는 것이고, 파일을 불러오지 않는다.
- REA 의미 그래프의 자식 프로세스 관계는 `powershell.exe`, `taskkill.exe` 실행뿐이고, `core/dist`의 `.js` 파일을 직접 실행하는 관계는 없다.

### 7-3. 확인된 사실 — 아무도 부르지 않는 파일 28개 (진입점 후보)
전수 그래프에서 다른 파일이 한 번도 import하지 않는 `.js`는 28개다.

| 성격 | 파일 |
|---|---|
| 앱 시작점 | `main.js` |
| 별도 서버 | `mcp/playwright-mcp-server.js` (`tools/mcp-playwright.mjs`를 거쳐 별도 프로세스로 실행됨. 아래 표 참고) |
| 타입만 있는 파일 | `agent/agent-evidence-types.js`, `agent/agent-todo-types.js`, `agent/agent-tool-types.js`, `image/types.js`, `license/types.js`, `models/types.js`, `projects/types.js`, `scheduler/types.js`, `sessions/types.js`, `sidecars/types.js` |
| 그 밖 | `agent/agent-claim-gates.js`, `agent/agent-embedding-index.js`, `agent/agent-explain-fallback.js`, `agent/agent-external-report-grounding.js`, `agent/agent-loop.js`, `agent/agent-run-step-state.js`, `agent/agent-symbol-chunks.js`, `agent/agent-task-checklist.js`, `agent/agent-workspace-index.js`, `agent/path-hints.js`, `agent/repo-map.js`, `chat/orchestrator-context.js`, `http/api-context.js`, `scheduler/execution-config.js`, `setup/optional-runtimes.js`, `sidecars/sidecar-mutations.js` |

**빌드 밖에서 파일 경로로 직접 부르는 곳 (확인):** `core/src`, `core/config`, `shell`, `tools`의 `.ts`·`.cs`·`.mjs`·`.js`·`.json`·`.ps1`를 파일 경로 문자열로 전수 검색했다.

| 파일 | 직접 부르는 곳 | 성격 |
|---|---|---|
| `main.js` | `shell/CqrPa.Shell/ApiProcessHost.cs`, `tools/launch-shell.ps1`, `tools/launch-cqr.ps1`, `package.json`의 `start:api` | 앱 시작점 |
| `mcp/playwright-mcp-server.js` | `tools/mcp-playwright.mjs`가 import. 이 스크립트는 `core/src/browser/playwright-mcp-client.ts`가 별도 프로세스로 띄운다 | 내부 브라우저 MCP 서버. 프롬프트 모듈은 부르지 않는다 |
| `agent/agent-task-checklist.js` | `tools/verify-coding-iq.mjs`, `tools/verify-harness-goldens.mjs`, `tools/verify-harness-policy.mjs`, `tools/verify-next-test-runtime.mjs`, `tools/lab/*` | 검사·실험 스크립트 전용 |
| `scheduler/execution-config.js` | `tools/verify-personal-scheduler.mjs` | 검사 스크립트 전용 |
| `sidecars/sidecar-mutations.js` | `tools/verify-workspace-lock.mjs` | 검사 스크립트 전용 |
| 나머지 23개 (`agent-explain-fallback.js`, `chat/orchestrator-context.js`, `setup/optional-runtimes.js`, 타입 파일 10개 등) | 없음 (`optional-runtimes`는 같은 이름의 `.json`만 참조됨) | 앱 실행 경로에서 쓰이지 않음 |

> [!INFERENCE] 추론 전제
> - 근거: 위 검색은 파일 경로 문자열 일치만 본다. 경로를 문자열 조각으로 조립해 실행하는 경우는 잡히지 않는다.
> - 범위: 이 조건에서 `agent-explain-fallback.js`와 `agent-task-checklist.js`는 앱이 실행될 때 프롬프트에 영향을 주지 않는다. `agent-task-checklist.js`는 검사 스크립트에서만 쓰인다.

### 7-4. 확인된 사실 — 시스템 프롬프트나 LLM 호출 흔적이 있는 파일 (전수 문자열 검사)
`.js` 323개 전부에서 `role: 'system'`, `system…:` 필드, LLM 호출 함수(`chatCompletion`, `cloudChat.complete` 등), LLM 주소(`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `api.openai.com` 등), `.md` 파일 이름을 찾았다. **40개** 파일에서 나왔다.

- `role: 'system'`을 직접 만드는 파일은 10개다: `agent-context-assembler`, `agent-run-helpers`, `agent-run-loop`, `agent-tool-protocol`, `approval-auto-review`, `step-budget-review`, `browser-vision-agent`, `local-chat`, `cloud-chat`, `prompt-context-cache`. 전수 검사에서 **새로 나온 파일은 없다.**
- LLM 호출 흔적만 있는 파일: `agent-llm-step`, `openai-compatible`, `vision-chat`, `deep-research`, `chat/modes/image-gen`, `chat-orchestrator`.
- LLM 주소 문자열만 있는 파일(기록·설정용): `llm-usage-log`, `llm-usage-summary`, `provider-store`, `provider-wire-api`, `responses-compatible`.
- 나머지는 `.md` 파일 이름만 담은 파일이다(문서 저장·설치·스킬 패키지 등).

### 7-5. 확인된 사실 — 자기만의 시스템 프롬프트나 LLM 호출이 있는 숨은 진입점

| 파일 | 내용 | 조립 경로 |
|---|---|---|
| `agent/approval-auto-review.ts` | `buildApprovalReviewSystemPrompt(mode)`(679행), `chatCompletion` 직접 호출(566행) | **독립.** `defaultChatSystemInstruction`을 거치지 않음 |
| `agent/step-budget-review.ts` | `buildStepBudgetSystemPrompt()`(306행), `chatCompletion`(277행) | 독립 |
| `browser/browser-vision-agent.ts` | 고정 상수 `SYSTEM`(200행) | 독립 |
| `agent/agent-tool-protocol.ts` | `out.unshift({ role: 'system', content: extra })`(54행) | 에이전트 경로 안에서 system 메시지를 하나 더 붙임 |
| `providers/vision-chat.ts` | `chatCompletion`을 얇게 감싼 함수 | 부르는 쪽에 따라 다름 |
| `research/deep-research.ts:50` | `cloudChat.complete(llmId, prompt, undefined, [], undefined, …)` | `cloud-chat` 기본 지시만 들어감(스킬 없음) |
| `chat/modes/image-gen.ts:53` | `cloudChat.complete(...)` | `cloud-chat` 기본 지시 |
| `agent/agent-llm-step.ts` | 에이전트 LLM 호출 5곳 | 에이전트 9단 조립 결과를 씀 |

### 7-6. 추론된 해석
- 원래 보고서 1-3의 "LLM 호출부 7곳"에는 `approval-auto-review`, `step-budget-review`, `browser-vision-agent`의 **독립 프롬프트 3개**가 빠져 있다. 이 3개는 한국어 규칙이나 외부 내용 주의 문구 같은 공통 지침을 받지 않는다(원본을 직접 읽어 확인). 통합 레지스트리(원래 보고서 4장)에 등록할 대상에 넣어야 한다.
- 전체 분석으로 **이 3개 말고 숨은 프롬프트 진입점은 더 없다**는 것을 확인했다. 모듈별 호출자 목록과 빌드 밖에서 직접 실행하는 파일도 7-2·7-3에서 확인했다. 남은 미확인은 경로를 문자열 조각으로 조립해 실행하는 경우뿐이다.

---

## 8. 원래 보고서 5장 미확인 항목 처리 결과

| 번호 | 항목 | 결과 |
|---|---|---|
| 1 | 채팅 총괄부 분기 순서 | 확인 완료(1장) |
| 2 | 외부 통신·로컬 조립 | 확인 완료(2장) |
| 3 | 내부 저장 형식 | 확인 완료. 자동 요약 기능은 없음(검색 기준) |
| 4 | 레거시 참조 | 확인 완료. 참조가 남아 있음 |
| 5 | 배포 기본값·환경 변수 | 확인 완료. `MY_AGENT_BRAND_MANUAL_URL` 이름 문제 발견 |
| 6 | 테스트 자산 | 확인 완료(정정). 에이전트 system 스냅샷 11개 있음·통과. 채팅·스킬·보조 경로는 없음. 두 검사 모두 릴리즈 점검 미연결 |
| 7 | 나머지 빌드 파일 | 전체 확인. REA 661개 전부 파싱(실패 0), JS 323개 전수 그래프. 직접 17개·간접 42개, 동적 import 0건, 독립 프롬프트 3개 외 추가 없음 |

이 부록의 결과는 본문 `docs/prompt-management-analysis.md`(개발자용)과 `docs/prompt-management-analysis-easy.md`(비개발자용)에 편입되었다. 프로그램 구조 문서(`docs/architecture-overview.md`)는 프롬프트 개선과 별개 작업이다.
