# MoveClick — Technical Architecture

Status: Phase 1 (working MVP). This document describes what is built, why, and what is
deliberately left for later phases. Anything not marked "implemented" is a plan, not a feature.

## 1. Development environment (inspected 2026-12-17)

| Item | Value | Consequence |
|---|---|---|
| OS | macOS 15.6 (arm64) | macOS is the first, fully tested automation target |
| Node | 20.19 default, 22.23 available via nvm | Project pins Node 22 (`.nvmrc`) — Electron 45, Vite 8 and the OpenAI SDK need ≥ 22.12 |
| Swift | 6.1 (Command Line Tools, SDK 15.5) | Native macOS helper is written in Swift and compiled locally |
| Displays | 1920×1080 external (main) + 2560×1600 Retina built-in | Coordinate mapping must handle per-display scale; Phase 1 drives the main display |
| `CGDisplayCreateImage` | **unavailable** in the macOS 15 SDK | Screenshots use ScreenCaptureKit (`SCScreenshotManager`, macOS 14+) |

## 2. High-level design

```
┌──────────────────────── Electron app ────────────────────────┐
│ Renderer (React, sandboxed, no Node)                         │
│   Dashboard / Workspace · Provider settings · History        │
│   Overlay HUD (separate window, always on top)               │
│            ▲  window.agent.*  (typed, whitelisted)           │
│ Preload (contextBridge)                                      │
│            ▼  ipcRenderer.invoke / on                        │
│ Main process                                                 │
│   IPC handlers ── validate input, never return secrets       │
│   AgentEngine  (observe → plan → act → verify loop)          │
│     ├─ LLMProvider        (Anthropic | OpenAI-compatible)    │
│     ├─ DesktopDriver      (macOS helper | unsupported stub)  │
│     ├─ SafetyPolicy       (validation + confirmation rules)  │
│     └─ Observer           (capture, settle, change detect)   │
│   KeyStore (safeStorage → OS keychain-backed encryption)     │
│   SettingsStore / HistoryStore (JSON in userData)            │
└───────────────────────────────┬──────────────────────────────┘
                                │ JSON lines over stdio
                    ┌───────────▼────────────┐
                    │ desktop-helper (Swift) │  CGEvent · ScreenCaptureKit
                    │                        │  NSWorkspace · AX permission
                    └────────────────────────┘
```

Layering rule: `src/main/agent/*` imports **only** interfaces (`LLMProvider`, `DesktopDriver`)
and shared types. It has no Electron imports, so the whole loop is unit-tested in plain Node
with fake providers and drivers.

## 3. Key technical decisions

### 3.1 Native automation via a Swift helper process (not a Node native addon)
- Native Node addons (robotjs, etc.) must be rebuilt for every Electron ABI and several are
  unmaintained; nut.js moved to a commercial registry.
- A separate helper binary has no ABI coupling, is testable from plain Node, and can be
  swapped per OS behind the same `DesktopDriver` interface (Windows: a C#/.NET helper using
  `SendInput` + UI Automation; Linux: an X11 helper — Phase 3).
- The helper exposes a closed command set. It never runs a shell. App launch uses
  `/usr/bin/open -a <name>` with an argument vector and a strict name whitelist.

### 3.2 Screenshots: ScreenCaptureKit, resized in the helper
- The helper captures one display and scales it to fit `maxWidth × maxHeight`
  (default 1280×800) **before** it leaves the machine. The model sees exactly the pixels we
  map back from, so the provider never resizes it behind our back (which would silently
  break coordinates).
- JPEG (quality 0.75) keeps payloads small; image token cost depends on dimensions.
- The app's own windows can be excluded at capture time by PID (`excludePids`), so the agent
  never sees its own UI. (Overlay placement/click-through is decided in Part 7.)
- The mouse cursor is not drawn into screenshots: it added more noise to change detection than
  some real changes (measured: cursor move 0.081 vs typing two characters 0.041 mean diff).
- A 96×60 area-averaged grayscale fingerprint and an optional 320 px thumbnail (for task
  history, ~16 KB vs ~230 KB) are returned with every capture.

### 3.2a Local change detection (`src/main/agent/observer.ts`)
- A fingerprint cell "changed" when its gray level moves by ≥ 16. Calibrated on this machine:
  an idle editor with a blinking caret changes 0 cells, typing two characters changes ~4.
- Only cells inside the **frontmost window** are compared. On a live desktop other regions keep
  changing (clocks, notifications, videos, the user's other apps); whole-screen comparison made
  "did my action do anything?" unreliable. A different frontmost app or a moved/resized window
  always counts as a change.
- After each action the observer waits a per-action delay, then polls every 250 ms until two
  captures match (settled) or `settleTimeoutMs` passes. All of this is local and free.

### 3.3 Coordinate model
`screenshot pixel (x, y)` → `global point = display.origin + (x, y) × (display.width / imageWidth)`.
All driver calls use macOS global display points. Coordinates outside the screenshot are
rejected before execution. Implemented in `src/main/agent/coords.ts` (unit-tested).

### 3.4 Agent loop — stateless steps, not an ever-growing chat
Each step sends **one** request containing:
1. the static system prompt and tool definitions (prompt-cache friendly prefix),
2. the user goal, the agent's own running notes, the last N actions with their results,
3. the current screen state (front app, window title, whether the last action changed the
   screen) and **one** current screenshot.

Why: sending the whole conversation re-sends every old screenshot (cost grows
quadratically), and on newer Claude models editing earlier turns (e.g. dropping old images)
invalidates replayed thinking blocks. Stateless steps keep cost per step constant, are
identical for every provider, and need no history surgery. Continuity is carried by the
action log and a `notes` field the model writes on every action ("memory").

Loop (`src/main/agent/engine.ts`):
```
observe   capture → wait until screen settles → fingerprint
plan      provider.nextAction(goal, notes, log, observation)   → exactly one tool call
validate  schema + bounds + policy (src/shared/actions.ts, src/main/agent/policy.ts)
confirm   if action is sensitive → pause and ask the user (overlay)
act       driver executes
verify    next observation; "screen changed?" is computed locally and reported to the
          model, which must judge whether the step worked before choosing the next one
repeat    until finish / stop / step limit / consecutive-error limit
```
Pause/stop are checked between every phase; stop also aborts the in-flight HTTP request.

### 3.5 Structured actions only
The model can call only these tools (one per step): `click`, `double_click`, `right_click`,
`move_mouse`, `drag`, `scroll`, `type_text`, `press_key`, `launch_application`,
`switch_application`, `wait`, `finish`. Every call is validated (types, ranges, key names,
text length, coordinates within the screenshot) before anything touches the desktop.
There is **no** shell/code-execution tool.

### 3.6 Safety
- Global emergency stop: `Cmd+Shift+Esc` (registered as a global shortcut while running).
- Overlay HUD is always visible while the agent runs (current step, pause/stop).
- Confirmation is required when (a) the model marks an action `sensitive` (send, submit,
  purchase, delete, pay — the system prompt requires this), or (b) a local rule matches
  (e.g. `cmd+backspace`, `cmd+q`, `shift+cmd+delete`, `type_text` containing a newline
  while the front app is a mail client). Local rules exist because model compliance alone
  is not a safety guarantee; they are conservative, not complete.
- The system prompt forbids bypassing logins/CAPTCHAs/security dialogs; such screens end
  the task with a request for the user to take over.

### 3.7 AI providers (BYOK)
`LLMProvider` interface: `listModels()`, `nextAction(request, signal)`.
- `AnthropicProvider` — official `@anthropic-ai/sdk`, Messages API, base64 images,
  `tool_choice: auto` with parallel tool use disabled (forced tool choice is rejected by the
  newest models), optional `output_config.effort` only when the user sets it.
- `OpenAICompatibleProvider` — official `openai` SDK, Chat Completions + tools, custom
  `baseURL`. Covers OpenAI, Google Gemini (OpenAI-compatible endpoint), OpenRouter, local
  servers (Ollama / LM Studio) that support vision + tools.
- **No model name is hardcoded.** "Test connection" calls the provider's list-models
  endpoint, which both validates the key and fills the model picker. Users may also type
  a model id.
- Separate "planning" and "vision" model slots are stored; in Phase 1 every step needs
  vision, so the vision model drives the loop. Text-only planning is Phase 2.

### 3.8 Secrets
- Keys are encrypted with Electron `safeStorage` (macOS: key held in the login Keychain;
  Windows: DPAPI; Linux: libsecret/kwallet) and written to `userData/secrets.json`.
  If OS encryption is unavailable the app refuses to store keys (no plaintext fallback). On
  Linux, Chromium's `basic_text` backend (a hardcoded password) counts as unavailable.
  Implemented in `src/main/store/keystore.ts`.
- Keys live only in the main process. The renderer gets `KeyStatus`: `{ provider, hasKey, hint }`
  where `hint` is the last 4 characters (only for keys of 12+ characters), plus `unreadable`
  when a stored key can no longer be decrypted (e.g. the keychain entry was replaced).
- A custom endpoint must use `https://`; plain `http://` is accepted only for localhost, so a key
  never crosses the network unencrypted.
- Errors are passed through a redactor that strips anything looking like a key before
  they reach logs, history or the UI.
- Requests go directly from the user's machine to the provider. There is no backend.

### 3.9 Persistence (`src/main/store/`)
JSON files in `app.getPath('userData')`. No native DB module → no Electron ABI rebuilds.

```
secrets.json            encrypted keys (KeyStore)
settings.json           provider/model choices, agent limits, history options (SettingsStore)
history/index.json      task summaries for the history list
history/tasks/<id>.json one task: steps, results, 320 px thumbnails (~0.7 MB for 40 steps)
```

- Writes are atomic (temp file + rename) and files are owner-only (`0600`). A file that isn't
  valid JSON is renamed to `<name>.corrupt-<time>` and the store starts fresh; nothing is
  silently deleted.
- Settings load leniently (each bad value falls back to its default, so a damaged file never
  blocks startup) and save strictly (a change from the renderer is rejected as a whole, with
  reasons, if any part is invalid).
- History text is passed through the redactor, with every saved key as a known secret, before
  it is written. Task ids are validated, so an id can't point outside `history/tasks/`. Task
  files are shape-checked when read. The oldest tasks are deleted beyond `maxTasks` (default
  200). At startup, tasks still marked running are marked failed (the app quit mid-task).
- History can be turned off, or kept without thumbnails, in settings.

## 4. Folder structure

```
native/macos/DesktopHelper.swift   Swift automation helper (compiled to resources/bin)
scripts/build-native.mjs           builds the helper for the current OS
src/shared/                        types + action schema/validation shared by all processes
src/main/
  index.ts                         app lifecycle, windows, global shortcut
  ipc.ts                           IPC handlers (single place that touches renderer input)
  agent/                           engine, prompt, tools, policy, coords, observer
  automation/                      DesktopDriver interface, macOS driver, factory
  providers/                       LLMProvider interface, Anthropic, OpenAI-compatible
  store/                           keystore (safeStorage), settings, history
src/preload/index.ts               contextBridge API (no raw ipcRenderer exposure)
src/renderer/                      React + Tailwind UI (main window + overlay)
tests/                             vitest unit tests; tests/integration = real desktop
```

## 5. Phase plan

| Phase | Scope | State |
|---|---|---|
| 1 | Electron app, chat input, BYOK (Anthropic + OpenAI-compatible), screenshot capture, vision-driven mouse/keyboard, agent loop with verify, pause/resume/stop, overlay, emergency stop, basic history | **this release** |
| 2 | Multi-monitor selection, accessibility-tree observations, local OCR (Apple Vision), file-management tools with confirmation, voice input, text-only planner model, usage cost estimates, retry from history | planned |
| 3 | Windows helper (SendInput + UI Automation), Linux X11 helper, plugin/tool SDK, signed builds, error recovery strategies | planned |

## 6. Known limitations (Phase 1)
- Only macOS automation is implemented. On Windows/Linux the app starts, but the driver
  reports "unsupported platform" and the agent will not run.
- Only the main display is driven.
- Key-name mapping assumes a US ANSI layout for shortcuts (typed text is layout-independent).
- Accuracy of clicks depends on the chosen model's grounding ability; models without good
  pixel grounding will mis-click.
