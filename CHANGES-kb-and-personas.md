# Knowledge-base storage fix + Personas

## 1. Upload limit (~17 files) removed

**Cause:** Studio kept every knowledge-base chunk in browser localStorage, in up to four copies
(Studio drafts, published profiles, KB cache, per-user cache). Chromium caps localStorage at
roughly 5-10 MB, and the save error was swallowed, so files past ~17 were silently dropped.

**Fix:**
- `public/kb-store.js` (new) moves the large arrays (`kbChunks`, `kbTables`, `chunks`) out of
  localStorage into gzip-compressed files on disk. Only a short reference stays behind.
  Reads put the data back automatically, so existing code is unchanged.
- Files live in `%APPDATA%\slm-forge\kb\` (for example `studio.<assistant id>.kbChunks.json.gz`).
- `main.js`: new `/api/kb/*` routes (`handleKbStore`) that read and write those files.
- Existing knowledge bases in localStorage are moved to disk the first time a page loads.
- Studio now shows an error toast if a save fails instead of failing silently.
- **Export assistant as .zip / Import .zip** in the Studio sidebar: the assistant, its personas
  and its knowledge base in one compressed file.

Loaded on: `studio.html`, `index.html` (chat), `agents.html`, `orchestrator.html`.

## 2. Personas

A persona is a layer on top of an assistant, not a copy. The assistant keeps its role,
knowledge base and strict-mode rules; the persona adds tone, audience, style and optionally
its own temperature and max answer length. The persona block goes *after* the assistant's
prompt and says the rules above still apply, so a persona can't loosen grounding.

- `public/personas.js` (new): shared prompt logic (`SLMPersonas.compose`, `genParams`).
- **Studio > Step 7 Test:**
  - Personas card: create, edit and delete personas, add 3 starter personas, choose the default
    persona for chat, and allow chat users to switch personas.
  - "Answer as" selector on the test console.
  - **Compare personas side by side:** one question, up to 3 personas, one shared
    knowledge-base search. Columns fill one after another, since the local model answers one
    request at a time.
- **Publish** sends `personas`, `defaultPersonaId` and `allowPersonaSwitch`. Supabase stores
  them in the profile metadata (`db-adapter.js` and the adapter inside `index.html`).
- **Chat:** a "Persona" dropdown in the chat header, shown only when the assistant allows
  switching and has personas. The choice is remembered per assistant. The default persona
  applies even when the switcher is hidden.

## Not changed / follow-ups
- Supabase still stores published chunks inside the profile row's `avatar` JSON. Very large
  knowledge bases may hit Supabase request limits on publish. A separate `kb_chunks` table
  would need a schema migration on your project.
- The Google Sheets backend (`resources/gas-backend.js`) does not store personas yet. On the
  same machine the chat falls back to the locally published copy.

## Backups
Originals of every changed file are in `_backup_before_kb_personas/`, along with the patch
scripts in `tools/`.
