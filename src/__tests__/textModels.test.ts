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
 * The text (non-Live) Gemini models: which ids the server uses, which the
 * broker allows, and the thinking level every call carries.
 *
 * functions/ has no test runner of its own, so models.ts (no imports) is
 * imported directly and the Firebase-bound files are checked as source, the
 * way liveToken.test.ts does it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_THINKING_LEVEL,
  EMBEDDING_MODEL,
  FLASH_LITE_MODEL,
  FLASH_MODEL,
  POST_SESSION_MODELS,
} from '../../functions/src/models';
import { GEMINI_FLASH_MODEL } from '../services/geminiBroker';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('text models (functions/src/models.ts)', () => {
  it('runs every text job on Gemini 4 at thinking level LOW', () => {
    expect(FLASH_MODEL).toBe('gemini-helium');
    expect(FLASH_LITE_MODEL).toBe('gemini-helium');
    expect(DEFAULT_THINKING_LEVEL).toBe('LOW');
    expect(POST_SESSION_MODELS).toEqual(['gemini-helium']);
    expect(EMBEDDING_MODEL).toBe('gemini-embedding-001');
  });

  it('keeps the browser constant in step with the server', () => {
    expect(GEMINI_FLASH_MODEL).toBe(FLASH_MODEL);
  });
});

describe('invokeGemini broker allow-list', () => {
  const source = read('functions/src/invokeGemini.ts');
  const block = source.match(/ALLOWED_MODELS[^=]*= new Set<string>\(\[([\s\S]*?)\]\);/);

  it('allows exactly the models CarBot features use', () => {
    expect(block).not.toBeNull();
    const entries = block![1]
      .split('\n')
      .map((l) => l.trim().replace(/,$/, ''))
      .filter((l) => l && !l.startsWith('//'));
    expect(entries).toEqual(['FLASH_MODEL', 'FLASH_LITE_MODEL', "'gemini-embedding-001'"]);
  });

  it('defaults the thinking level when the caller sends none', () => {
    expect(source).toMatch(
      /if \(safeConfig\.thinkingConfig === undefined\) \{\s*safeConfig\.thinkingConfig = \{ thinkingLevel: DEFAULT_THINKING_LEVEL \};/,
    );
  });

  it('still copies only allow-listed config keys (never spreads the client config)', () => {
    expect(source).toContain('for (const key of ALLOWED_CONFIG_KEYS)');
    expect(source).not.toMatch(/\.\.\.config\b/);
  });
});

describe('post-session jobs', () => {
  it.each(['functions/src/memoryExtraction.ts', 'functions/src/cleanTranscript.ts', 'functions/src/sessionSummaryEmail.ts'])(
    '%s sends thinkingLevel and no thinkingBudget',
    (file) => {
      const source = read(file);
      expect(source).toContain('thinkingConfig: { thinkingLevel: DEFAULT_THINKING_LEVEL }');
      expect(source).not.toContain('thinkingBudget');
    },
  );
});

describe('KnowledgeCommon', () => {
  it('is pointed at the broker model for date/time parsing', () => {
    // KnowledgeCommon 1.3.1 defaults to gemini-3.5-flash-lite, which the
    // broker refuses.
    expect(read('src/index.tsx')).toContain('models: { dateTime: GEMINI_FLASH_MODEL }');
  });
});

describe('no Gemini 2.x or 3.x text model in code', () => {
  // Live ids have their own guard (liveModelGuard.test.ts). 3.8-flash-tts and
  // image models are not used by CarBot. Lines marked model-history may name
  // old ids.
  const RETIRED = /gemini-[23](\.\d+)?-(flash|pro)/;

  function walk(dir: string): string[] {
    return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : walk(rel);
      return /\.(ts|tsx)$/.test(e.name) ? [rel] : [];
    });
  }

  it('names none outside model-history lines', () => {
    const hits: string[] = [];
    for (const file of [...walk('src'), ...walk('functions/src')]) {
      read(file)
        .split('\n')
        .forEach((line, i) => {
          if (RETIRED.test(line) && !line.includes('model-history')) hits.push(`${file}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits.join('\n')).toBe('');
  });
});
