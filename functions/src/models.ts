// Copyright 2026 Andrew Brook
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Gemini model IDs used by CarBot's Cloud Functions — the single place these
 * live on the server. The client-side equivalent for the one model the
 * browser names directly is `GEMINI_FLASH_MODEL` in
 * `src/services/geminiBroker.ts`; keep the two in sync.
 *
 * Since 2026-12-29 every text call runs on Gemini 4 (`gemini-helium`, the
 * Gemini 4 Flash-class model; note the id has no "4-"), per the owner's
 * decision to retire Gemini 2.x and 3.x.
 * model-history: gemini-3.8-flash and gemini-3.5-flash-lite before that.
 * Verified on 2026-12-29 with a real call
 * on the Gemini API (generativelanguage v1beta, API key), the API these
 * functions call. A retired ID returns 404, so re-verify before changing.
 * The `probeModels` callable (probeModels.ts) sends a 1-token prompt to every
 * model in POST_SESSION_MODELS from the /diagnostics page so a retired model
 * shows up red instead of failing silently in the nightly jobs (#32).
 */

/** Gemini 4 Flash-class — memory extraction, session summary, schedule parsing. */
export const FLASH_MODEL = 'gemini-helium';

/**
 * Clean-transcript generation (large input, low reasoning). Gemini 4 has no
 * separate Lite id, so this is the same model; the constant stays so the
 * call sites keep saying which job they are.
 */
export const FLASH_LITE_MODEL = 'gemini-helium';

/**
 * Thinking level for the post-session jobs and the broker's default.
 * gemini-helium thinks at HIGH unless told otherwise, which is slow, costly,
 * and spends the `maxOutputTokens` budget before any text appears. These are
 * extraction and rewriting tasks, so LOW is enough. Never send a 2.5-style
 * `thinkingBudget` to it.
 */
export const DEFAULT_THINKING_LEVEL = 'LOW';

/** Text embeddings for the Wikipedia RAG cache (still served; successor is gemini-embedding-2). */
export const EMBEDDING_MODEL = 'gemini-embedding-001';

/** Models exercised by the post-session pipeline; each is probed by `probeModels`. */
export const POST_SESSION_MODELS: readonly string[] = [...new Set([FLASH_MODEL, FLASH_LITE_MODEL])];
