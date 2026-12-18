# MoveClick — Phase 1 TODO

Kaam ek-ek part karke hoga. Har part khatam hone par test hoga, uske baad hi agla part shuru hoga.

Legend: `[x]` done · `[~]` in progress · `[ ]` pending

---

## Part 1 — Foundation ✅

- [x] Development environment check (macOS 15, Node 22, Swift 6.1, displays)
- [x] Architecture document — `docs/ARCHITECTURE.md`
- [x] Project scaffold — `package.json`, tsconfig, `electron.vite.config.ts`, `vitest.config.ts`, `.nvmrc`, `.gitignore`
- [x] Dependencies install (Electron 45.8.1; production deps: 0 vulnerabilities)

## Part 2 — macOS native helper + Desktop driver ✅

- [x] Swift helper — `native/macos/DesktopHelper.swift` (mouse, keyboard, ScreenCaptureKit screenshot, apps)
- [x] Helper refuses input commands without Accessibility (macOS would silently drop them otherwise)
- [x] Bug fix: long-lived helper reported a stale frontmost app → main run loop now runs; `activateApp` verifies the switch
- [x] Native build script — `scripts/build-native.mjs`
- [x] Helper compile + basic commands work (`ping`, `displays`, `cursor`, `frontmostApp`)
- [x] `DesktopDriver` interface (OS-independent) — `src/main/automation/driver.ts`
- [x] JSON-lines client (timeouts, crash restart, error mapping) — `src/main/automation/helper-client.ts`
- [x] macOS driver — `src/main/automation/macos.ts`
- [x] Unsupported-platform driver (Windows/Linux, clear error instead of fake behavior) — `unsupported.ts`
- [x] Permission check before running — `src/main/automation/readiness.ts`
- [x] Unit tests — `tests/helper-client.test.ts`, `tests/automation.test.ts` (13 passing)
- [x] Real desktop tests — `tests/integration/macos-driver.test.ts` (`npm run test:desktop`) — 8/8 passing
  - [x] displays · screenshot (JPEG, resized, verified visually) · mouse move exact point
  - [x] TextEdit: type text (unicode + newline) · `cmd+a` · click positions caret · scroll down/up
  - [x] app switch with live frontmost check · unsafe input rejected
  - [ ] `drag` and `double_click` not yet verified on the real desktop → check in Part 9
- [x] Permissions granted to VS Code (Accessibility + Screen Recording)

## Part 3 — Action schema + validation ✅

- [x] Action types + validator — `src/shared/actions.ts`
- [x] Shared types — `src/shared/types.ts`
- [x] Unit tests — `tests/actions.test.ts` (71 passing): valid/invalid actions, key combos, out-of-bounds coordinates, text limits, app names
- [x] Sync test: every key the validator accepts exists in the Swift helper's key table
- [x] Bug fix: coordinate like 1279.6 passed the check, then rounded to 1280 (off-screen)
- [x] Bug fix: app-name rule now identical to the Swift helper's (`Safari:` was accepted in TS, rejected in Swift)
- [x] `finish` always carries a summary
- [x] Mutation check: re-introducing each bug makes the tests fail

## Part 4 — AI providers (BYOK) ✅ (live API call pending — needs your key)

- [x] `LLMProvider` interface + `ProviderError` — `src/main/providers/types.ts`
- [x] Tool definitions (provider-neutral JSON schema) — `src/main/agent/tools.ts`
- [x] Anthropic adapter (official SDK, image input, one tool call, prompt cache on system+tools, refusal/max_tokens handling) — `anthropic.ts`
- [x] OpenAI-compatible adapter (OpenAI, Gemini, custom base URL; bad JSON args, local-server quirks) — `openai-compatible.ts`
- [x] `listModels()` = key validation + model picker; Anthropic: drops retired models, reports image support. No hardcoded model names
- [x] Error redaction (API keys never in logs/errors) — `redact.ts`
- [x] Security fix: SDKs silently read `ANTHROPIC_*` / `OPENAI_*` env vars (base URL, custom headers, telemetry, org id) → scrubbed + explicit options — `env.ts`
- [x] Unit tests with mocked HTTP (real SDK request/response shapes, retries, abort, errors) — 71 new tests, mutation-checked
- [ ] Live call against the real Anthropic / OpenAI API with your key → Part 9 (or earlier if you want)

## Part 5 — Agent engine ✅

- [x] Coordinate mapping (screenshot pixels → screen points, multi-display offsets) — `agent/coords.ts`
- [x] Observer: capture, wait-until-settled, change detection — `agent/observer.ts`
  - [x] Calibrated on the real desktop: blinking caret = 0 changed cells, typing "hi" = 4
  - [x] Fix: cursor hidden from screenshots (it was noisier than typing), fingerprint 32×20 → 96×60
  - [x] Fix: compare only the frontmost window (background activity made whole-screen detection unreliable)
  - [x] Helper returns front window bounds + 320 px thumbnails for history
- [x] System prompt (static, cacheable) + per-step message (goal, notes, action log, screen state) — `agent/prompt.ts`
- [x] Safety policy: model-flagged sensitive actions + local rules (cmd+q, cmd+delete, empty Trash, Return in terminals/messaging apps, opening a terminal) — `agent/policy.ts`
- [x] Engine loop: observe → plan → validate → confirm → act → verify — `agent/engine.ts`
- [x] Pause / resume / stop (stop aborts the in-flight API request, waits and confirmations)
- [x] Limits: max steps, 5 failed steps in a row, transient API errors retried without using steps; usage tracking
- [x] Unit tests with fake provider + fake driver — 68 new tests; mutation check found a gap (pause during a confirmation) → test added
- [x] Real desktop tests: 10/10 passing, no leftover files
  - [x] Fix: tests used "Untitled" TextEdit docs, which autosave drafts to iCloud → now use temp .txt files (2 leftover test files moved to Trash)

## Part 6 — Storage ✅

- [x] KeyStore — `safeStorage` encryption (OS keychain), no plaintext fallback — `src/main/store/keystore.ts`
  - [x] Linux: Chromium's `basic_text` backend (hardcoded password) counts as unavailable
  - [x] Encrypt → decrypt round-trip checked before a key is saved
  - [x] Renderer-safe status only (`hasKey`, last 4 for keys ≥ 12 chars, `unreadable` if the keychain entry changed)
  - [x] Verified with real Electron `safeStorage` on this Mac (Keychain): no plaintext on disk, reads back after reopen
- [x] Settings store (JSON in userData) — `src/main/store/settings.ts`
  - [x] Load is lenient (bad values → defaults), save is strict (whole change rejected with reasons)
  - [x] Custom base URL: https anywhere, plain http only for localhost; no credentials in the URL
  - [x] New `history` settings: enabled, save thumbnails, max tasks
- [x] History store (tasks, steps, small thumbnails) — `src/main/store/history.ts`
  - [x] One file per task + index (rebuilt from task files if lost/corrupt)
  - [x] Keys redacted before writing; task ids validated (no path traversal); files on disk shape-checked
  - [x] Oldest tasks pruned beyond `maxTasks`; tasks cut off by a quit/crash marked failed at startup
- [x] Atomic writes (temp + rename), owner-only file permissions, corrupt files kept as `*.corrupt-<time>`
- [x] Tests — 79 new (302 total), mutation-checked (18/18 real mutations caught)

## Part 7 — Electron main process

- [ ] App lifecycle + main window (sandbox, contextIsolation, no nodeIntegration)
- [ ] Preload bridge — typed `window.agent` API only
- [ ] IPC handlers (input validation, never return secrets)
- [ ] Overlay HUD window (always on top while running)
- [ ] Global emergency stop — `Cmd+Shift+Esc`
- [ ] Hide main window while agent runs, bring back after

## Part 8 — UI (React + Tailwind)

- [ ] Layout + navigation
- [ ] Dashboard: chat input, agent status, recent tasks
- [ ] Workspace: live screen preview, current action, timeline, pause/resume/stop
- [ ] Provider settings: provider, API key, test connection, model picker, effort
- [ ] Permissions screen (status + open System Settings)
- [ ] History screen (task list, step logs)
- [ ] Overlay HUD UI (current step, pause/stop, confirmation dialog)

## Part 9 — End-to-end test + docs

- [ ] `npm run typecheck` + `npm test` clean
- [ ] Real run with your API key: e.g. "Open TextEdit and type hello"
- [ ] Real run: "Open Safari and search for Laravel jobs"
- [ ] Fix whatever breaks
- [ ] README (setup, dev, build, permissions, BYOK), `.env.example`, LICENSE, third-party licenses

---

## Part 10 — Open-source release

- [ ] Follow `docs/OPEN_SOURCE.md` (decisions → clean repo → LICENSE → README → public repo → CI → protect main → docs → release → announce)

---

## Later (Phase 2 / 3 — not in this MVP)

- Multi-monitor selection, accessibility tree, local OCR, file management tools, voice input
- Text-only planning model, cost estimates, retry from history
- Windows helper (SendInput + UI Automation), Linux X11 helper, plugin system, signed builds
