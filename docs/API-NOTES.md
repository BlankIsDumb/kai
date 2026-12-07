# ai.kmitl.ac.th: API notes (reverse-engineered, 2026-11-23)

This is an unofficial interface; anything here can change when the site redeploys. "Verified" means it was observed
live against the real site on 2026-11-23. "From bundle" means it was read from the site's JavaScript but not exercised.

Origin: `https://ai.kmitl.ac.th`. Stack: TanStack Start (React SPA + server functions), Vercel AI SDK v5 chat,
Better Auth with the SSO (OIDC) plugin.

## 1. Authentication

### 1.1 Sign-in flow (verified up to the IdP page)
1. `POST /api/auth/sign-in/sso`, JSON body `{"providerId":"kmitl","callbackURL":"/chat"}`, no cookies needed.
   The response is JSON `{ "url": "https://sso.kmitl.ac.th/realms/kmitl/protocol/openid-connect/auth?client_id=…&code_challenge=…&code_challenge_method=…&redirect_uri=…&response_type=…&scope=…&state=…" }`
   and it sets state cookies on ai.kmitl.ac.th. Keep them: the callback needs them.
2. `GET` that URL, which leads to the **Keycloak** login page (realm `kmitl`). The page is rendered client-side by a
   Keycloakify theme, but the HTML contains a `const kcContext = { … }` object (see
   `fixtures/keycloak-login-excerpt.html`) with:
   - `url.loginAction`: the form POST target, JSON-escaped (`\/`). It is
     `https://sso.kmitl.ac.th/realms/kmitl/login-actions/authenticate?session_code=…&execution=…&client_id=…&tab_id=…`.
   - `realm.password: true` and `loginWithEmailAllowed: true`, so a username/password form exists.
   - `social.providers`: `google` and `microsoft` identity-provider buttons (with relative `loginUrl`).
   - `pageId: "login"`.
3. Standard Keycloak password login is `POST loginAction`, `application/x-www-form-urlencoded`, with fields
   `username`, `password` (optionally `credentialId=`), sending the Keycloak cookies (`AUTH_SESSION_ID`,
   `KC_RESTART`, …) from step 2. On success Keycloak 302s to the `redirect_uri` on ai.kmitl.ac.th
   (`redirect_uri` is verified as `https://ai.kmitl.ac.th/api/auth/sso/callback/kmitl`, scope
   `openid email profile`, response_type `code`, with PKCE). Follow it with the ai.kmitl.ac.th cookies: Better
   Auth then sets the session cookie and redirects to `/chat`. On a wrong password Keycloak returns 200 with the
   login page again: a new `kcContext` that has a `message` object (type `error`). **Not verified live**, because
   it needs the user's password.
4. If a Keycloak SSO session is still alive (cookies `KEYCLOAK_SESSION`, `KEYCLOAK_IDENTITY`), step 2 redirects
   straight back to the callback with no form.
- The user's account has **no OTP/2FA** (per the user, on both machines).
- **Browserless password login works (verified live 2026-11-23).** The Keycloak cookies `AUTH_SESSION_ID`,
  `KC_RESTART`, `KEYCLOAK_IDENTITY`, `KEYCLOAK_SESSION` and `KC_AUTH_SESSION_HASH` live on sso.kmitl.ac.th. The
  site session cookie is `__Secure-better-auth.session_token`. With only the Keycloak cookies, the SSO round trip
  re-issues a site session with no password (verified).
- The user signs in with the **username/password form**. The Google/Microsoft buttons are the same university
  account, so kai doesn't support them.

### 1.2 Session (verified)
- `GET /api/auth/get-session` with the session cookie returns
  `{ session: { expiresAt, createdAt, updatedAt, … }, user: { id, name, email, role, … } }`, or `null` when signed out.
  Session lifetime is **7 days** from creation; Better Auth may extend it on use (`updateAge`, unconfirmed).
  Responses can carry `Set-Cookie` that refreshes the session cookie, so always store updated cookies.
- The cookie names were not readable from page JS (httpOnly). Treat the jar as opaque: store every cookie the
  origin sets.
- Sign-out in the UI goes to `GET /api/auth/sso/logout`.

### 1.3 Bearer token (verified)
- `GET /api/auth/token` (cookie auth) returns `{ "token": "<JWT>" }`. The JWT is 3-part, lifetime **72 h**
  (`exp - iat = 259200`), with claims `iat, exp, iss, aud, sub, id, name, email, role, …`.
- **`POST /api/chat` needs BOTH the session cookie AND `Authorization: Bearer <JWT>`.** Bearer alone (cookies
  omitted) returns **401**.

## 2. Chat (verified)

### 2.1 Request
`POST /api/chat`, headers `content-type: application/json`, `authorization: Bearer <JWT>`, plus cookies.
```json
{
  "id": "<threadId>",                 // OMIT to start a new thread (verified: new thread created)
  "proposedNewAssistantId": "<random id>",
  "model": "gpt-6-1-sol",             // model id, see 3.2
  "message": { "role": "user", "messageId": "<random id>", "parts": [ { "type": "text", "text": "…" } ] },
  "enabledTools": [],                  // UI default is ["web_search"]; [] disables web search
  "tutorMode": false,
  "imageSize": "1:1",
  "reasoningEffort": "high",          // "low" | "medium" | "high" (only values in the UI)
  "mcpOverrides": {},
  "trigger": "submit-message"
}
```
The random ids the UI uses are 21-char nanoid-style strings; any unique `[A-Za-z0-9_-]{21}` works.

### 2.2 Response
`200`, `content-type: text/event-stream`, AI SDK v5 UI-message stream. Each event is `data: <json>\n\n`, and it
ends with `data: [DONE]`. Event types seen:
- `start` `{messageId}`
- `data-threadid` `{data: threadId}`, `data-streamid` `{data: streamId}`, `data-modelname` `{data: "GPT 6.1 Sol"}`
  (the display name of the model that actually ran)
- `start-step` / `finish-step`
- `reasoning-start|delta|end` (the delta is usually empty or redacted for Claude models)
- `text-start` / `text-delta` `{id, delta}` / `text-end`
- `tool-input-start` `{toolCallId, toolName}`, `tool-input-delta` `{inputTextDelta}`,
  `tool-input-available` `{toolCallId, toolName, input}`, `tool-output-available` `{toolCallId, output}`
- `finish` `{finishReason: "stop" | "length" | …}`. **`length` means the output was cut off** (seen with Opus 5.5
  high on a 70 KB prompt).
- `message-metadata` `{messageMetadata: {incomplete: bool}}`
- AI SDK `error` events `{type:"error", errorText}` have been observed (see §2.5). Non-2xx JSON errors with codes
  such as `rate_limit:chat` ("You have reached your weekly usage quota"), `unauthorized:auth`, `forbidden:auth`,
  `not_found:chat` and `forbidden:chat` are still known only from the client bundle.
- Resume a dropped stream: `GET /api/chat-stream/<streamId>` with the same headers (from bundle).

Fixtures: `fixtures/sse-text.txt` (real), `fixtures/sse-tools-truncated.txt` (a real tool stream, with reasoning
events and `finishReason: length` spliced in for test coverage).

### 2.3 Model-side workspace tools (verified)
The model has its own **per-thread** workspace, with tools `list_files`, `read_file`, `write_file`, `edit_file` and
`present_files`. They are always available (they are not part of `enabledTools`). `write_file` output:
`{path, fileId, versionId, version, size, created}`. `edit_file` presumably returns the same shape (unverified).

### 2.4 Downloading workspace files (verified)
`GET /api/workspace/file?v=<versionId>` (cookies) answers **302** to a pre-signed S3 URL on
`https://hstd1.s3.kmitl.ac.th/aikmitl-media/workspace/…?X-Amz-Algorithm=…&X-Amz-Signature=…` (verified live).
Fetching that URL with **no** cookies returns the raw content (`text/plain` for text files). Browsers follow the
redirect transparently. Without cookies the endpoint answers 401. Optional `&inline=1`.

### 2.5 Uploads go into the model's workspace (verified live 2026-11-24)
**Upload:**
- `POST /api/files/upload`, multipart with fields `file` (the blob, with a filename) and `fileName`. kai's session
  cookies are enough (no bearer needed; a bearer also works).
- The upload is independent of any thread. Its reply is
  `{ key: "attachments/<userId>/<ms>-<uuid>-<name>", fileName, fileType, fileSize, uploadedAt, success: true }`.
- For PDFs the reply also has `pdf: { pageCount, tokenEstimate, scanned }`.

**Attaching to a message:** reference the key in the chat body's user message parts, before the text part:
```json
{ "type": "file", "data": "<key>", "mimeType": "text/plain", "filename": "probe.txt" }
```
This works for a new thread and for later messages in an existing thread (verified from kai with `gpt-6-luna`).

**What the server does with it:**
- It copies each file into the thread's **workspace**.
- The user message's `metadata.turnContext` gets a manifest that the model sees:
  `Workspace files:\n- probe.pdf (v1, 607 B, pdf, read-only)\n- probe.png (v1, 75 B, image, read-only)\n- probe.txt (v1, 54 B, text, editable)`.
  The same text is in `metadata.workspaceManifest`.
- **Text files are not pasted into the prompt.** The model reads them on demand with `read_file`.
- Text files are **editable** in the workspace. PDFs and images are **read-only**.
- The web UI says of PDFs: "This model reads the whole file, pictures included". Gemini Flash Lite answered from
  the PDF and the image without a tool call.

**Other facts:**
- **The model gets attached text files' contents in the message itself (verified 2026-11-24).**
  - With `util.ts` and `Foo.cs.txt` attached, `gpt-6-luna` answered from their contents with **no tool call**
    (2579 input tokens).
  - The workspace copy is extra, for later `read_file` / `edit_file`.
  - **Telling the model to `read_file` attached files is wasteful.** A review that did so cost $0.0202 (14.7k
    input) against $0.0094 (3.2k) for the inline prompt, with the same verdict.
- **Attachments stay in the history, and caching makes them cheap after the first turn:**

  | Turn | Content | Input tokens | Cost |
  |---|---|---|---|
  | 1 | a 46 KB file attached | 15,336 | $0.0015 |
  | 2 | "ok2" | 15,420 | $0.0002 |
  | 3 | a question about the file's last line | 15,517 | $0.0002 |

  The model answered turn 3 correctly from the cached content.
- **Server checks (verified with kai uploads):**
  - The server checks the **last** extension of `fileName`, case-insensitively.
    - Rejected: `Foo.cs`, `review.diff`, `a.patch`, `Makefile`, `.gitignore`, `x.txt.cs`, a `.bin`.
    - Accepted: `Foo.cs.txt`, `review.diff.txt`, `Makefile.txt`, `FOO.TXT`, `notes.MD`.
    - The MIME type sent doesn't matter.
    - A rejection is HTTP 400 `{"error":"Unsupported file type: <name>"}`.
  - **Size limit: 5 MB per file.** A larger file gets HTTP 400 `{"error":"File size exceeds 5MB limit. Current size: <n> bytes"}`.
  - **Folder paths in `fileName` are kept:** `src/deep/path.ts` appears in the workspace as `src/deep/path.ts`.
  - **At most 32,000 estimated tokens per text file (verified 2026-11-25).** The upload is rejected with HTTP 400
    and `File "<name>" exceeds 32,000 token limit (estimated: <n> tokens)`.
    - The site estimates characters ÷ 4: a 249,156-character diff was reported as 62,289 tokens. So the cap is
      128,000 characters per text file.
    - Found on a 13-new-file refactor, whose diff was 249k characters. Earlier reviews (diffs under 50k
      characters, full files under 91k) never hit it.
  - **At most 10 files per message (verified 2026-11-25 on `gpt-6-luna`).**
    - 10 tiny files work. With 11, every upload succeeds, but the chat send fails within about 2 s with the generic
      `API_ERROR` "Something went wrong. Please try again later." Nothing is charged.
    - Found when a `kai review` of 8 changed files needed 11 attachments: brief, guide, diff and the 8 files.
- **Workspace list function** (`706740198c…`, `{threadId}`):
  - Item shape: `[{id, path, versionId, version, size, contentType, kind:"text", editable:true, source:"upload",
    createdAt, updatedAt}]`.
  - It returns `[]` for a thread without files, and so do **8 other** `{threadId}` candidates. Discovery can only
    classify it with a thread that has files.
- **Accepted types** (the web file input's `accept`): `image/*`, `.md .mdx .txt .csv .tsv .log .tex .js .jsx .ts
  .tsx .py .java .c .cpp .go .rs .php .rb .swift .kt .dart .sql .sh .toml .ini .vue .svelte .css .scss .html .xml
  .json .yaml .yml .docx .xlsx .pdf`.
- **Costs:**
  - The probe with a txt, a png, a pdf, `list_files` and `read_file` on Gemini 3.1 Flash Lite: $0.0019, 13.5k
    prompt tokens across the tool steps.
  - The kai test on `gpt-6-luna`: $0.0004 per message.
- **The web UI now also sends `messages`** (the full UI message array) alongside `message` in the chat body. kai
  sends only `message`, which still works.
- **kai doesn't find the workspace-list function yet:** discovery reports
  `Server function not found: workspaceFiles`. Its probe probably ran on threads with no files. The id prefix in
  §3.2 is `706740198c`. The step that adds files has to fix the probe.

**2026-12-07.** Image attachments to `gemini-4-argon` failed with PNG, JPEG and GIF. The stream sent
`start`, thread and stream IDs and a model name, then an error before any `start-step`. Later text-only sends
in that chat also failed on Argon. Another model could see the saved image. PDF and text attachments worked on
Argon. The same failure was confirmed on the site's own page on 2026-12-07.

## 3. Server functions (verified)

### 3.1 Calling convention
- `GET /_serverFn/<64-hex id>`, headers `x-tsr-serverFn: true`, `accept: application/json`, plus cookies.
- **Requires a same-origin hint (verified live):** without an `Origin`, `Referer` or `Sec-Fetch-Site` header the
  server answers **403 Forbidden** (text/plain), even for GET. kai sends `Referer: https://ai.kmitl.ac.th/chat` on
  every site request. An unknown function id answers `500 {"status":500,"unhandled":true,"message":"HTTPError"}`.
- With arguments: add query `?payload=<JSON>`, where the JSON is **seroval** `toJSON` output of `{ data: <args> }`,
  shaped `{"t":<node>,"f":127,"m":[]}` (`fixtures/serverfn-payload-threadId.json`).
- The response is `application/json` with header `x-tss-serialized: true`. The body is a seroval JSON node tree
  for `{ result, error, context }`. Node types seen: `t:0` number (`s`), `t:1` string (`s`), `t:2` constant
  (`s`: 0 null, 1 undefined, 2 true, 3 false), `t:9` array (`a`), `t:10` object (`p.k` keys / `p.v` values),
  `t:11` null-prototype object.
  Decode with the `seroval` package (`fromJSON`) or a small decoder covering those types.
- **Ids are content hashes and change when the site redeploys.** Discover them (see 3.3) instead of hard-coding.

### 3.2 Functions needed in phase 1 (ids as of 2026-11-23, identification by result shape)
| Purpose | Args | Result shape (keys) | id prefix on 2026-11-23 |
|---|---|---|---|
| Quota | none | `daily`, `weekly`, `combined`, each `{usedPercent, remainingPercent, resetAt(ms), status}` | `9da4a69182` |
| Cost estimates | none | `estimates: { <modelId>: {weeklyPercent, weeklyPercentPer100kTokens} }` | `6c22bf683e` |
| Economy mode | none | `enabled, allowedModelIds[], fallbackModelId, modelAliases, title, message, enabledAt` | `b7c58c91d9` |
| User settings | none | `userId, defaultModelId, favoriteModelIds, quota{used,total,resetAt}, …` | `a8bbe18750` |
| Workspace list (phase 2) | `{threadId}` | array of `{id, path, versionId, version, size, contentType, kind, editable, source, createdAt, updatedAt}` | `706740198c` |
| Get thread (phase 2) | `{threadId}` | `{id, title, createdAt, updatedAt, isLive, currentStreamId, …}` | `dc396efe00` |
| Thread messages (phase 2) | `{threadId}` | array of `{id, threadId, messageId, role, parts[], createdAt, …}` | `1b638e8ca6` |
| Thread list (phase 2) | paginated | `{page[], isDone, continueCursor}` | `94ddffffd2` |

Model ids seen in the estimates (2026-11-23): `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`,
`claude-haiku-4-5`, `claude-haiku-5-5`, `claude-opus-5`, `claude-opus-5-5`, `claude-sonnet-4-5`, `claude-sonnet-4-6`,
`claude-sonnet-5`, `claude-sonnet-5-5`, `deepseek-v4-1-flash`, `deepseek-v4-pro`, `gemini-3.1-pro`, `gemini-3.5-flash`,
`gemini-3.5-flash-lite`, `gemini-3.7-flash`, `gemini-3.8-flash`, `gemini-4-argon`, `google/gemini-3.1-flash-lite`
(the UI default), `gpt-5`, `gpt-5-1`, `gpt-5-2`, `gpt-5-3-codex`, `gpt-5-5`, `gpt-5-6-luna`, `gpt-5-6-sol`,
`gpt-5-6-terra`, `gpt-5-mini`, `gpt-5-nano`, `gpt-6-1-sol`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6-sol`, `grok-4.7`,
`kimi-k3`, `perplexity/sonar-pro`.

### 3.3 Discovery (built; live-verified 2026-11-23)
The site references **576** JS files transitively (diagram and editor libraries). Two library references
(`/assets/elk-worker.min.js`, `/assets/elk-api.js`) 404. Every server function needed is in the main bundle or
its direct references (depth 1), so kai crawls breadth-first, probes after each level, and stops once quota and
estimates are found.
1. `GET /chat` (HTML), and find the main module `<script type="module" src="/assets/index-<hash>.js">`. Its
   filename is the cache key.
2. Download the main module plus every `assets/*.js` it references (about 140 files, roughly 1–2 MB total).
3. Regex the GET server functions: `` \.handler\(\w+\(`([0-9a-f]{64})`\)\) `` preceded by
   `` ({method:`GET`}) `` (pattern seen: ``X=pe({method:`GET`}).handler(de(`<hash>`))``). There are about 30.
4. Call each with no payload and classify it by the result keys (table 3.2). Functions that need arguments or admin
   rights fail harmlessly. Only GET functions are probed, never POST.

## 4. Quota semantics (measured 2026-12-07)

Requests draw from today's allowance first and spill into the weekly reserve. On the measured account the pots
held $1 and $5 respectively. The weekly reserve can be set per user. `combined` is the weighted consumption
of the two pots and matches the site's header. The quota response supplies each bucket's `resetAt`.

The site holds a fixed amount while a request runs and replaces it with the real charge within about 3 seconds
of the answer ending. Observed holds were:

| Model | Hold |
|---|---|
| GPT 6 Luna | $0.01 |
| GPT 6.1 Sol | $0.05 |
| Opus | $0.25 |

On GPT 6.1 Sol, a 180,827-token prompt used the normal rate. At 284,812 tokens, input cost 2× and output 1.5×.
A 292,632-token follow-up had the same step on fresh and cached input. kai uses 272,000 tokens as the nominal
step and a margin for counting input approximately. The step was measured on Sol.

The site bundle names `rate_limit:chat` for weekly quota, `bad_model:api` for unavailable or unaffordable models,
and `lite_mode:chat` for Economy Mode. These codes came from the bundle. Their live responses and behavior with
an empty weekly reserve are unverified.

## 5. Economy Mode
When `enabled`, the **web UI** silently swaps any model not in `allowedModelIds` to `fallbackModelId`, and Image
Studio and Movie Maker are paused. Whether the server itself rejects or swaps a direct API call to a premium model
is unknown. Check `data-modelname` in the stream.

## 6. Threads and message history (verified live 2026-11-23)

Function ids are as of 2026-11-23, and these server functions **take arguments**: send
`?payload=<seroval toJSON of {data: …}>` (§3.1). They were found in `threads-*.js`. The bundle's exported names are
`s` (list), `a` (messages) and `i` (get).

| Purpose | id prefix | data | result |
|---|---|---|---|
| List threads (recent first) | `94ddffffd2` | `{ numItems, cursor? }` (the cursor is `continueCursor` from the previous page; omit it for page 1) | `{ page: Thread[], isDone, continueCursor }` |
| Get one thread | `dc396efe00` | `{ threadId }` | `Thread`, or **`null`** for an unknown or foreign id (HTTP 200, no error) |
| Thread messages (all of them, no paging) | `1b638e8ca6` | `{ threadId }` | `Message[]`, oldest first |
| Search threads (by title; **`query` is required**: without it the call returns an error node) | `5a19abd1eb` | `{ query, numItems, cursor? }` (paging works like the list; matching is case-insensitive, anywhere in the title) | `{ page: Thread[], isDone, continueCursor }`. No match gives an empty `page` |

- `Thread` = `{ id, authorId, title, createdAt, updatedAt (ms), streamStartedAt, isLive, currentStreamId, pinned,
  projectId, modelGroup ("text"), tutorMode }`. The site generates titles automatically ("File Writing Test").
- `Message` = `{ id, threadId, messageId, type: "chat", role: "user" | "assistant", parts[], createdAt, updatedAt,
  metadata }`.
- User `metadata.turnContext.text` is a server-injected `<turn_context>Current time: …</turn_context>` block. Don't
  show it.
- Assistant parts are AI SDK UI parts:
  - `{type:"text", text}`
  - `{type:"reasoning", text}` (empty or redacted for Claude)
  - `{type:"step-start"}`
  - `{type:"tool-<name>", toolCallId, state:"output-available", input, output}`, where name is `write_file`,
    `present_files` and so on
- **Assistant `metadata` carries the exact usage and cost:**
  `{ modelId, modelName, priceTier ("cheap" | "high" | …), usdMicros, quotaCharged, incomplete, promptTokens,
  completionTokens, reasoningTokens, totalTokens, contextTokens, serverDurationMs, pricingSource:"kmitl-gateway",
  rawUsage{…} }`. `incomplete: true` matches `finishReason: length`.
- **The quota is a USD budget.** Daily% ≈ `usdMicros / 10_000`, so the daily cap is about **$1.00**. Site-bar
  (combined)% ≈ `usdMicros / 60_000`, about **$6**. Checks:

  | Message | usdMicros | Measured daily | Measured combined |
  |---|---|---|---|
  | Gemini Flash Lite tool call | 2 134 | +0.213% | +0.036% |
  | Opus 5.5 high review (36k in, 25 600 out, capped) | 693 064 | +69% | +11.5% |
- A tiny prompt still costs about 8k input tokens: the site's system prompt plus tool definitions.
- The Opus output stopped at exactly **25 600 completion tokens**, apparently a server-side cap.
- **Cache split and prices (measured 2026-11-28 on GPT 6.1 Sol).** `rawUsage.aiSdk.inputTokenDetails` has
  `noCacheTokens` and `cacheReadTokens`; `outputTokenDetails` has `textTokens` and `reasoningTokens`. Present on every
  Sol message read so far. Sol's prices, which reproduce all 10 Sol messages checked to within 1 µ$:
  - input $2.00 per million uncached tokens;
  - cached input $0.10 per million;
  - output $10.00 per million (reasoning included).

  Example: a file-round message with 15,189 uncached, 123,264 cached and 8,856 output tokens cost 131,264 µ$. A
  follow-up seconds later read about 114–123k tokens from cache. A message 3 hours later read only 2,304, so that
  cache had expired.
- **Compaction (seen 2026-11-27).** The site can replace earlier messages of a long chat with a summary.
  - **What it looks like:** a message with `role: "system"`, whose `metadata` holds `compactionModelId`
    (`google/gemini-3.8-flash`), `compactedThroughMessageId`, `compactedThroughCreatedAt`, `compactionSourceMessageIds`
    and `compactionSourceMessageCount`. Its text is the summary.
  - **The case:** a review chat of about 138k tokens was compacted about 4 minutes after its second answer.
    The second answer itself had the full context: 128,122 prompt tokens, 114,304 of them cached.
  - **The trigger isn't plain size:** a 147k chat wasn't compacted.
  - **Effects:**
    - Later turns see the summary instead of the original messages.
    - kai's message validator (`isMessage` in `src/api/threads.ts`) accepts only `user` and `assistant`, so
      `kai show` and every message lookup fail on a compacted chat with `SITE_CHANGED: Unexpected result for
      messages.`

Fixtures: `fixtures/serverfn-thread-search.json` (query "Beat", 2 hits), `fixtures/serverfn-thread-list.json` (one page, 4 items) and `fixtures/serverfn-thread-messages-tools.json`
(a user prompt plus an assistant reply with two `write_file` calls, a `present_files` call and text).
