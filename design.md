# CarBot — Technical Design

## 1. Architecture Overview

CarBot is a React/TypeScript SPA that uses VoiceCommon (`@andyfooblah/voice-common`) as its core framework. Firebase handles auth, database, and storage. Cloud Functions handle all server-side processing (memory extraction, email, transcript cleaning).

```
┌─────────────────────────────────────────────────────────────────┐
│                        Browser (SPA)                            │
│                                                                 │
│  ┌──────────┐  ┌────────────────┐  ┌───────────────────────┐  │
│  │  Auth    │  │  Session View  │  │  Management UI        │  │
│  │(VoiceCom)│  │ (VoiceCommon   │  │  • Context docs       │  │
│  │          │  │  useSession)   │  │  • Memory viewer      │  │
│  └──────────┘  └────────────────┘  │  • Transcript editor  │  │
│                                    │  • Settings           │  │
│                                    └───────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
         │                   │                    │
         ▼                   ▼                    ▼
  Firebase Auth       Gemini Live API       Firestore + GCS
                      (via VoiceCommon)

┌─────────────────────────────────────────────────────────────────┐
│                    Cloud Functions (Node 22)                     │
│                                                                 │
│  onSessionCompleted  →  extractMemories()                       │
│                      →  generateCleanTranscript()               │
│                      →  sendSessionSummaryEmail()               │
│                                                                 │
│  onEmailReceived     →  ingestEmailAsContextDocument()          │
│  (scheduled/webhook)                                            │
└─────────────────────────────────────────────────────────────────┘
         │
         ▼
  Gmail API (CarBot's own account)
```

---

## 2. Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | VoiceCommon (`@andyfooblah/voice-common` 0.17+) |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS v4 |
| Voice AI | Google Gemini Live 1 (`gemini-live-1`, since 2026-12-21; see 7.5) |
| Auth | Firebase Authentication (Google OAuth) |
| Database | Cloud Firestore |
| Storage | Firebase Cloud Storage |
| Backend | Firebase Cloud Functions v2 (Node.js 22) |
| Email | Gmail API (service account, CarBot's Gmail) |
| Testing | Vitest, React Testing Library; live conformance suite against the real Gemini Live API (see 7.5) |
| CI | GitHub Actions |

---

## 3. Firestore Data Model

All data is user-scoped. Every top-level document includes a `userId` field matching the Firebase Auth UID of the owner. Firestore rules enforce this at the database level.

### 3.1 `users/{uid}`

| Field | Type | Description |
|-------|------|-------------|
| `email` | `string` | Firebase auth email |
| `displayName` | `string` | Display name |
| `createdAt` | `Timestamp` | Account creation time |
| `timezone` | `string?` | IANA timezone |
| `routine` | `Routine?` | School schedule config (see §3.2) |
| `locations` | `LocationConfig?` | Home + school locations (see §3.3) |

### 3.2 `Routine` (embedded in `users/{uid}`)

| Field | Type | Description |
|-------|------|-------------|
| `schedule` | `Partial<Record<DayOfWeek, ScheduleEntry[]>>` | Per-day activity list. Only days with activities need entries. |
| `contextWindowMinutes` | `number` | Minutes before an activity's start (or after its end) that still count as "in transit". Default: 30. |

`DayOfWeek`: `'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun'`

`ScheduleEntry`:
```typescript
interface ScheduleEntry {
  name: string;        // e.g. "Drop-off", "Hockey", "Piano"
  startTime: string;   // HH:MM 24-hour local time, e.g. "07:15"
  endTime: string;     // HH:MM 24-hour local time, e.g. "08:15"
}
```

Example: a weekday school schedule with morning drop-off and afternoon pickup:
```json
{
  "schedule": {
    "Mon": [{ "name": "Drop-off", "startTime": "07:15", "endTime": "08:15" },
            { "name": "Pickup",   "startTime": "15:00", "endTime": "16:00" }],
    "Tue": [ ... ],
    ...
  },
  "contextWindowMinutes": 30
}
```

Days not present in `schedule` are treated as unscheduled. Activities are typed `'school_commute_morning'` or `'school_commute_afternoon'` based on time-of-day matching; any activity outside the two commute windows on a day with entries is `'school_day_other'`.

### 3.3 `LocationConfig` (embedded in `users/{uid}`)

| Field | Type | Description |
|-------|------|-------------|
| `homeCity` | `string` | Human-readable home city/neighborhood |
| `schoolName` | `string` | School name for context injection |
| `schoolAddress` | `string?` | Address (used for geolocation comparison, not stored with sessions) |

### 3.4 `sessions/{sessionId}`

Inherits from VoiceCommon `SessionMetadata`, plus:

| Field | Type | Description |
|-------|------|-------------|
| `userId` | `string` | Owner UID |
| `startTime` | `Timestamp` | Session start |
| `endTime` | `Timestamp \| null` | Session end; null while active |
| `audioUrl` | `string` | GCS URL for raw audio |
| `status` | `"active" \| "completed" \| "interrupted"` | Lifecycle state |
| `durationSeconds` | `number` | Total duration |
| `tripContext` | `TripContext` | Inferred context at session start (see §4.1) |
| `summary` | `string?` | One-line AI summary, set post-session |
| `contextDocIds` | `string[]` | IDs of context docs active at session start |

### 3.5 `sessions/{sessionId}/transcript/entries`

Single document (written by VoiceCommon during the session):
```
{
  entries: TranscriptEntry[],   // verbatim from Gemini input transcription
  version: number,              // always 1 for the original
  createdAt: Timestamp
}
```

### 3.6 `sessions/{sessionId}/transcript/clean`

Single document (written post-session by Cloud Function):
```
{
  entries: TranscriptEntry[],   // AI-corrected, punctuated, speaker-labeled
  version: number,
  generatedAt: Timestamp,
  model: string                 // which Gemini model generated this
}
```

### 3.7 `sessions/{sessionId}/transcriptEdits/{editId}` (subcollection)

Each edit creates a new immutable document. Note: edits live at the top-level
subcollection `transcriptEdits`, not under `transcript/`, because Firestore
path segments must alternate collection/document and `transcript/edits` would
be a document path (4 segments), not a collection.

```
{
  type: 'entries' | 'clean',   // which transcript was edited
  entries: TranscriptEntry[],
  editedAt: Timestamp,
  note: string?                 // optional user annotation
}
```

### 3.8 `sessions/{sessionId}/memories`

Single document (written post-session):
```
{
  facts: MemoryFact[],
  extractedAt: Timestamp,
  model: string
}
```

`MemoryFact`:
```typescript
interface MemoryFact {
  id: string;
  content: string;              // e.g. "Leo said his favorite dinosaur is the ankylosaurus"
  category: MemoryCategory;     // see §4.3
  importance: 1 | 2 | 3;       // 1=minor, 2=notable, 3=important
  tags: string[];
}
```

`MemoryCategory`: `'interest' | 'event' | 'plan' | 'fact' | 'preference' | 'relationship' | 'other'`

### 3.9 `memories/{memoryId}` (global index for search)

| Field | Type | Description |
|-------|------|-------------|
| `userId` | `string` | Owner UID |
| `sessionId` | `string` | Source session |
| `sessionDate` | `Timestamp` | When the memory was captured |
| `content` | `string` | Full text of the fact |
| `category` | `MemoryCategory` | Category |
| `importance` | `1 \| 2 \| 3` | Priority |
| `tags` | `string[]` | User-editable tags |
| `createdAt` | `Timestamp` | When extracted |
| `edited` | `boolean` | Whether user has modified this |

### 3.10 `context_documents/{docId}`

| Field | Type | Description |
|-------|------|-------------|
| `userId` | `string` | Owner UID |
| `title` | `string` | Human-readable title |
| `source` | `'upload' \| 'email' \| 'text'` | How it was created |
| `content` | `string` | Full text content (≤ 50,000 chars) |
| `tags` | `string[]` | User-applied tags |
| `active` | `boolean` | Whether included in session context |
| `createdAt` | `Timestamp` | Creation time |
| `updatedAt` | `Timestamp` | Last update |
| `emailId` | `string?` | Source email ID if `source === 'email'` |
| `filename` | `string?` | Original filename if `source === 'upload'` |

### 3.11 `emails/{emailId}`

| Field | Type | Description |
|-------|------|-------------|
| `userId` | `string` | Owner UID |
| `gmailMessageId` | `string` | Gmail message ID (for deduplication) |
| `from` | `string` | Sender address |
| `subject` | `string` | Email subject |
| `receivedAt` | `Timestamp` | Email receipt time |
| `processedAt` | `Timestamp?` | When ingested into context docs |
| `contextDocId` | `string?` | Resulting context_document ID |
| `body` | `string` | Plain-text email body (≤ 50,000 chars) |

---

### 3.12 Data lifecycle (#34)

- `users/{uid}.audioRetentionDays?: 30 | 90 | 365 | null` — how long session audio is kept; `null` = forever, unset = default 90. Validated by Firestore rules.
- `sessions/{id}.audioPurgedAt?: Timestamp` — written by the nightly `enforceAudioRetention` job when the `.webm` is deleted (and `audioUrl` cleared). Transcripts / memories are kept.
- Deletion is server-side only: `deleteSession` (doc + `transcript/*` + `transcriptEdits/*` + `memories/*` + fanned-out `memories/{id}` + Storage object) and `deleteAccount` (all sessions, `context_documents`, `emails`, `memories`, `_usage`, `users/{uid}`, the `sessions/{uid}/` Storage prefix, then the Auth user). Firestore rules deny client `delete` on `sessions/*` and `users/*`. Pure selection logic in `functions/src/retentionPolicy.ts` (tested from the root suite).

## 4. Feature Design

### 4.1 Trip Context Inference

At session start, CarBot calls `inferTripContext(userId, now)`:

```typescript
type TripContext =
  | 'school_commute_morning'
  | 'school_commute_afternoon'
  | 'school_day_other'
  | 'non_school_day'
  | 'unstructured';

function inferTripContext(routine: Routine | undefined, now: Date): TripContext
```

Logic:
1. If no routine configured → `'unstructured'`
2. If current day not in `schoolDays` → `'non_school_day'`
3. If current time within `contextWindowMinutes` of `morningDepartureTime` → `'school_commute_morning'`
4. If current time within `contextWindowMinutes` of `afternoonPickupTime` → `'school_commute_afternoon'`
5. Otherwise → `'school_day_other'`

The context is converted to a natural-language phrase in the system instruction builder:
```
"It's a Tuesday morning and the family is heading to school."
"It's a Wednesday afternoon and the family is heading home after school."
```

### 4.2 Session System Instruction Assembly

`buildCarbotInstruction(context: SessionContext): string` assembles:

1. **Base persona** — CarBot's personality (friendly, curious, kid-appropriate)
2. **Trip context** — from §4.1
3. **Location** — city name from browser geolocation or configured home city
4. **Recent memories** — top N facts from `memories` collection, ordered by `sessionDate DESC, importance DESC`
5. **Active context documents** — full content for short docs (< 2000 chars), summary stub for longer ones
6. **Recent session timestamps** — human-readable labels for the last 3 sessions (e.g. "Monday at 8 AM"), so the bot can reference prior conversations

Total assembled instruction target: ≤ 8000 tokens.

### 4.3 Memory Extraction (Cloud Function)

`onSessionCompleted` triggers `extractMemories(sessionId)`:

1. Fetch clean transcript (or raw if clean not yet available)
2. Call Gemini with a structured extraction prompt requesting a JSON array of `MemoryFact[]`
3. Write facts to `sessions/{sessionId}/memories`
4. Fan out each fact to `memories/{memoryId}` (for cross-session search)
5. Generate one-line session summary; write to `sessions/{sessionId}.summary`

Extraction prompt requests facts in categories: interests, events (with dates), plans, preferences, relationships, notable quotes.

### 4.4 Clean Transcript Generation (Cloud Function)

`onSessionCompleted` triggers `generateCleanTranscript(sessionId)`:

1. Fetch raw transcript entries
2. Call Gemini with a cleanup prompt: fix transcription errors, add punctuation, add speaker labels (`[Parent]`, `[Leo]` or generic `[Child]`)
3. Write result to `sessions/{sessionId}/transcript/clean`

Speaker labels use child's name if configured in user profile; otherwise generic.

### 4.5 Gmail Integration — Inbound

> **Status: disabled since 2026-11-15** (owner decision, issue #36). Sections 4.5 and 4.6 describe the design when email is on. Both are gated by one switch, `EMAIL_FEATURES_ENABLED` in `functions/.env` (default and current value `false`), read by `functions/src/emailFlag.ts`:
>
> - **Inbound:** `ingestEmailsScheduled` is exported from `index.ts` only when the flag is `true`, so while it is off neither the function nor its Cloud Scheduler job is deployed. firebase-tools does not pass dotenv values to the process that discovers which functions to deploy, so the export decision reads `functions/.env` directly (`emailFeaturesEnabledAtLoad`). `ingestEmails()` also returns immediately if called with the flag off.
> - **Outbound:** `sendSessionSummaryEmail` logs one line and returns before any Firestore, Gemini or Gmail call; the other two `onSessionCompleted` tasks are unaffected. The `sendSummaryEmailForSession` callable returns `{ success: false, disabled: true }`.
> - **Client:** `vite.config.ts` reads the same line and injects it as a build-time constant (`EMAIL_FEATURES_ENABLED` in `src/config/features.ts`); Settings shows "Currently off" in place of the recap-email toggle and Diagnostics hides "Re-send summary email".
> - **Kept:** the code, the Gmail secrets, `users.emailSummariesEnabled`, and existing `emails/` and email-sourced `context_documents/`.
>
> Re-enable steps are in the README, "Email (currently disabled)".

Architecture: A scheduled Cloud Function runs every 15 minutes (or can be manually triggered):

1. Authenticate with Gmail API using OAuth2 credentials stored in Cloud Function secrets
2. Fetch new messages incrementally via the Gmail history API (falls back to a full unread fetch when the stored historyId expires)
3. For each new message:
   - **DMARC gate**: read Gmail's own `Authentication-Results` verdict (topmost header with authserv-id `mx.google.com`) and require `dmarc=pass`. Messages failing DMARC are dropped (marked read, never ingested) — a spoofed `From:` of a registered parent must not become a context document in a kid-facing bot.
   - **Registered-sender gate**: parse the sender address from `From:` and require it to match a registered user's email in the `users` collection. Unknown senders are dropped (marked read).
   - Parse `subject`, `receivedAt`, plain-text body (multipart-aware, HTML fallback; body capped at 10,000 chars)
   - Write to `emails/{emailId}` (keyed by `gmailMessageId` for deduplication)
   - Write parsed content to `context_documents/{docId}` with `source: 'email'`, `active: true`
   - Mark email as read in Gmail
4. Update the stored historyId; Cloud Function exits

**Trust model:** attribution = DMARC-authenticated `From:` address matched against a registered user's email. Gmail evaluates SPF/DKIM/DMARC on receipt; the function reads that verdict rather than re-verifying signatures. Senders on domains with no DMARC policy fail the gate — all major consumer providers publish one, so in practice this excludes only unauthenticated or spoofed mail. There is no per-user opt-out flag; registration is the only per-user gate.

**Logging hygiene:** log lines never include the email subject or full sender address — sender is masked (`p***@example.com`) and `userId` is kept for trace correlation.

The CarBot Gmail address is a hardcoded constant in Cloud Function config.

### 4.6 Gmail Integration — Outbound (Session Summaries)

`onSessionCompleted` triggers `sendSessionSummary(sessionId)`:

1. Fetch session record + memories + clean transcript
2. Call Gemini to generate a 3-5 paragraph summary: overview, memorable moments, topics discussed, any dates/events mentioned
3. Compose email:
   - **To:** user's registered email
   - **From:** CarBot Gmail address
   - **Subject:** `"CarBot recap: [date] — [session summary one-liner]"`
   - **Body:** plain-text summary + link to transcript (deep link into web app)
4. Send via Gmail API

### 4.7 Transcript Editing

The transcript editor shows raw and clean transcripts side-by-side. Editing either:

1. User clicks "Edit" on a transcript view — enters edit mode (textarea or line-by-line)
2. User saves → POST to a Cloud Function (or direct Firestore write) that:
   - Creates `sessions/{sessionId}/transcript/edits/{newEditId}` with the full new content
   - The `type` field marks which transcript was edited
3. The session detail view always shows the most recent edit (by `editedAt`) for each type; a "Version history" toggle reveals older versions

Original `raw` and `clean` documents are never modified.

### 4.8 Context Document Management

The context library page (`/context`) lists all context documents sorted by `updatedAt DESC`. 

**Upload flow:**
1. User selects a file (`.txt`, `.md`, `.pdf`) — PDF is extracted to text client-side via `pdfjs-dist`
2. Text content is written to `context_documents/{docId}` with `source: 'upload'`

**Text entry flow:**
1. User pastes or types into a textarea and gives it a title
2. Written to `context_documents/{docId}` with `source: 'text'`

**Activation:** Toggle switch per document. Active documents are injected into the next session's system instruction.

---

## 5. Cloud Storage Layout

```
sessions/{userId}/{sessionId}.webm    # Raw audio (mixed, WebM/Opus 128kbps)
```

(Inherits from VoiceCommon — no changes to the storage layout.)

---

## 6. Firestore Indexes

| Collection | Fields | Query purpose |
|------------|--------|---------------|
| `sessions` | `userId ASC, startTime DESC` | Session history list |
| `sessions` | `userId ASC, status ASC, startTime DESC` | Filter active sessions |
| `memories` | `userId ASC, sessionDate DESC, importance DESC` | Context injection |
| `memories` | `userId ASC, tags ASC, sessionDate DESC` | Tag-filtered memory search |
| `context_documents` | `userId ASC, active ASC, updatedAt DESC` | Active doc list for injection |
| `emails` | `userId ASC, receivedAt DESC` | Email inbox view |

---

## 7. Security

### 7.1 Firestore Rules (summary)

```
sessions/{sessionId}: allow read, write if request.auth.uid == resource.data.userId
sessions/{sessionId}/transcript/**: allow read, write if userId matches session owner
sessions/{sessionId}/memories: allow read, write if userId matches session owner
sessions/{sessionId}/transcript/edits/{editId}: allow read, write if userId matches
memories/{memoryId}: allow read, write if request.auth.uid == resource.data.userId
context_documents/{docId}: allow read, write if request.auth.uid == resource.data.userId
emails/{emailId}: allow read, write if request.auth.uid == resource.data.userId
users/{uid}: allow read, write if request.auth.uid == uid
```

### 7.2 Storage Rules

```
sessions/{userId}/{sessionId}.webm: allow read, write if request.auth.uid == userId
```

### 7.3 Gmail Credentials

Gmail API credentials (OAuth2 refresh token or service account key) are stored as Cloud Function environment secrets (Firebase Secret Manager). Never written to Firestore or returned to the client.

### 7.4 Gemini API key handling

`GEMINI_API_KEY` lives only in Firebase Secret Manager. CarBot's own client code routes every Gemini call through two server-side callables:

| Callable | Purpose | Per-user daily quota |
|---|---|---|
| `mintGeminiLiveToken` | Issues a single-use ephemeral token (~30 min TTL, ~60 s window to open the Live session) for browser-direct Gemini Live WebSocket auth | 200 |
| `invokeGemini` | Generic proxy for `ai.models.generateContent` — used for non-realtime text generation (schedule parsing in `SettingsPage`, etc.) with model allow-list and `maxOutputTokens` ceiling | 1000 |

VoiceCommon's `useSession` is wired up via the `tokenProvider` option of `initializeVoiceCommon` (see `src/index.tsx`), so the library asks CarBot for an ephemeral token before opening the Live WebSocket and never sees the long-lived key. The previous design — passing `geminiApiKey` straight to `initializeVoiceCommon` — has been removed; that pattern repeated the prior incident (key bundled in JS, harvested, abused).

**K1 — resolved.** KnowledgeCommon (Wikipedia RAG, date-time tools) now receives `{ invokeGemini, embedContent: embedGemini }` via `initializeKnowledgeCommon`, routing all of its Gemini calls through the same server-side brokers. No Gemini key exists in the client bundle; the ESLint `VITE_GEMINI_*` guard and the post-build bundle scanner enforce this on every build.


### 7.5 Gemini Live configuration

The Live model id is written once: `GEMINI_LIVE_MODEL` in `src/services/geminiBroker.ts`. Everything a Live session is configured with is assembled in `src/services/liveConfig.ts`, through VoiceCommon's `buildLiveConnectConfig` and `resolveThinkingConfig`. Those read VoiceCommon's Live model registry, which records what each model accepts (`gemini-live-1` takes MINIMAL by default and rejects XHIGH; model-history: the previous `gemini-3.8-live` rejected any `thinkingConfig`), so no path sets a thinking level itself: all pass `'auto'`.

Three code paths open a Live session, and all three go through `liveConfig.ts`:

| Path | File | How it connects | Config |
|---|---|---|---|
| Conversation | `hooks/useCarbotSession.ts` | VoiceCommon `useSession` | `carbotLiveSessionOptions(profile)`: model, `'auto'` thinking, the nine app tools (VoiceCommon appends `endSession`), the opening cue, the profile's voice. Server VAD with VoiceCommon's defaults; no turn-taking option is set |
| Voice audition | `services/voicePreview.ts` | direct `ai.live.connect` | `buildVoicePreviewConnectConfig(voiceName)`: same model and builder, the chosen voice, no tools |
| Diagnostics probe | `services/liveProbe.ts` | raw WebSocket | `buildLiveSetupMessage()`: a minimal `setup` frame for the same model. Green only when the server answers `setupComplete`; a rejection shows the close code and reason |

All three authenticate with a single-use ephemeral token from `mintGeminiLiveToken`. The token is not constrained to a model (`functions/src/liveTokenConfig.ts`), so the server holds no Live model id that could drift from the browser's.

Tests (README, "Testing"): offline tests pin the exact config of each path, capture what the hook passes to `useSession`, and scan the source for a second copy of the model id, a retired id, a hand-set thinking level or an unlisted Live path. The live suite (`npm run test:live`) sends the same configs, with the real system instruction for a synthetic family, to the real API, and includes a content-safety smoke test for the SAFETY block.

Function calls on the current model are asynchronous: the turn that issues a tool call completes at once, and the spoken answer to the tool result arrives as a further turn. The live suite's tool round trip expects this.

---

## 8. App Routes

| Route | Page | Description |
|-------|------|-------------|
| `/` | → `/sessions` | Redirect |
| `/sessions` | Session History | List of past sessions with date, duration, context, summary |
| `/sessions/new` | New Session | Live voice session with real-time transcript + waveform |
| `/sessions/:id` | Session Detail | Transcript viewer, memory highlights, audio player, edit UI |
| `/context` | Context Library | Upload/manage context documents, view email inbox |
| `/memories` | Memory Browser | Browsable/searchable memory facts across all sessions |
| `/settings` | Settings | Routine config, location config, profile |

---

## 9. Project Structure

```
src/
├── services/
│   ├── tripContext.ts        # inferTripContext() and schedule helpers
│   ├── geminiBroker.ts       # broker callables + GEMINI_LIVE_MODEL
│   ├── liveConfig.ts         # Live config of every path (see 7.5)
│   ├── liveProbe.ts          # diagnostics: token + Live session setup
│   ├── voicePreview.ts       # Settings voice audition (second Live path)
│   ├── instructionBuilder.ts # buildCarbotInstruction() - assembles system instruction
│   ├── contextDocuments.ts   # CRUD for context_documents collection
│   ├── memories.ts           # CRUD + retrieval for memories collection
│   ├── sessions.ts           # CarBot session fields (tripContext, summary, etc.)
│   ├── transcriptEditor.ts   # versioned transcript read/write helpers
│   └── userProfile.ts        # user profile Firestore helpers
├── hooks/
│   ├── useCarbotSession.ts   # wraps VoiceCommon useSession with CarBot context
│   └── useUserProfile.ts     # user profile read/write
├── components/
│   ├── auth/
│   │   └── LoginScreen.tsx           # Google OAuth login
│   ├── session/
│   │   ├── SessionView.tsx           # Live session page (/sessions/new)
│   │   └── TranscriptFeed.tsx        # Real-time transcript display
│   ├── history/
│   │   ├── SessionList.tsx           # Session history list (/sessions)
│   │   └── SessionDetail.tsx         # Session detail + transcript editor (/sessions/:id)
│   ├── context/
│   │   └── ContextLibrary.tsx        # Context document management (/context)
│   ├── memories/
│   │   └── MemoryBrowser.tsx         # Browse + edit memory facts (/memories)
│   ├── settings/
│   │   └── SettingsPage.tsx          # Routine, locations, profile config (/settings)
│   └── shared/
│       ├── Layout.tsx                # Nav layout + auth guard
│       └── ErrorBoundary.tsx         # React error boundary
├── __tests__/                        # Vitest unit tests
│   ├── instructionBuilder.test.ts
│   ├── tripContext.test.ts
│   ├── memories.test.ts
│   ├── contextDocuments.test.ts
│   ├── transcriptEditor.test.ts
│   ├── liveConfig.test.ts, useCarbotSession.test.tsx, voicePreview.test.ts,
│   │   liveProbe.test.ts, liveModelGuard.test.ts, liveToken.test.ts,
│   │   liveSyntheticSession.test.ts   # Live configuration (offline)
│   ├── live/                 # *.live.test.ts: real Gemini Live API, `npm run test:live` only
│   └── setup.ts
├── types.ts
├── App.tsx
└── index.tsx

functions/
└── src/
    ├── index.ts              # Cloud Function entry points
    ├── memoryExtraction.ts   # extractMemoriesFromSession() + generateCleanTranscript()
    ├── cleanTranscript.ts    # generateCleanTranscript()
    ├── sessionSummaryEmail.ts # sendSessionSummaryEmail()
    ├── emailIngestion.ts     # Gmail inbox polling + ingestEmailAsContextDocument()
    └── types.ts              # Shared Cloud Function types
```

---

## 10. Open Design Questions

1. **Memory retrieval strategy** — Simple recency + importance sort is the v1 approach. A future iteration could use Firestore vector search (or Vertex AI) for semantic retrieval. The data model supports either.

2. **Context document length** — Very long documents (e.g. multi-page PDFs) can't fit in the system instruction. v1 uses a truncation strategy; a future version could use RAG to pull relevant excerpts.

3. **Gmail OAuth vs. service account** — Service account requires Google Workspace; a personal Gmail account needs OAuth2 with a refresh token. v1 uses OAuth2 with a refresh token stored in Cloud Function secrets.

4. **Child's name** — The clean transcript generator and memory extractor will use the child's name if configured in settings. This is a user-supplied string, not inferred from conversation.

5. **Multi-child households** — v1 assumes one child. The data model doesn't preclude a `children: { name, age }[]` field in `users/{uid}` for a later iteration.
