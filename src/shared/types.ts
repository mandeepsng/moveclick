// Types shared by main, preload and renderer. No runtime imports from Node or Electron here.

export type ProviderId = 'anthropic' | 'openai' | 'gemini' | 'custom'

export interface ProviderMeta {
  id: ProviderId
  label: string
  /** Which adapter implements it. */
  adapter: 'anthropic' | 'openai-compatible'
  defaultBaseUrl?: string
  baseUrlEditable: boolean
  keyRequired: boolean
  note?: string
}

export const PROVIDERS: ProviderMeta[] = [
  { id: 'anthropic', label: 'Anthropic (Claude)', adapter: 'anthropic', baseUrlEditable: false, keyRequired: true },
  { id: 'openai', label: 'OpenAI', adapter: 'openai-compatible', defaultBaseUrl: 'https://api.openai.com/v1', baseUrlEditable: false, keyRequired: true },
  {
    id: 'gemini',
    label: 'Google Gemini',
    adapter: 'openai-compatible',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    baseUrlEditable: false,
    keyRequired: true,
    note: "Uses Gemini's OpenAI-compatible endpoint."
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    adapter: 'openai-compatible',
    baseUrlEditable: true,
    keyRequired: false,
    note: 'Any endpoint that implements /chat/completions with tools and image input (OpenRouter, LM Studio, Ollama, vLLM…).'
  }
]

export type Effort = '' | 'low' | 'medium' | 'high'

export interface ProviderSettings {
  baseUrl?: string
  /** Model that looks at screenshots and picks actions. Required to run. */
  visionModel?: string
  /** Reserved for Phase 2 text-only planning. Falls back to visionModel. */
  planningModel?: string
  /** Optional reasoning effort; empty = provider default (nothing sent). */
  effort?: Effort
}

export interface AgentSettings {
  maxSteps: number
  /** Screenshot is scaled to fit inside this box before it leaves the machine. */
  maxImageWidth: number
  maxImageHeight: number
  /** How many past actions are included in each request. */
  historyWindow: number
  /** Max time to wait for the screen to stop changing after an action. */
  settleTimeoutMs: number
  /** Hide the main window while the agent works. */
  hideWindowWhileRunning: boolean
}

export interface HistorySettings {
  /** Save finished tasks (goal, steps, results) on this computer. */
  enabled: boolean
  /** Also save the small screenshot taken at each step. */
  saveThumbnails: boolean
  /** Oldest tasks are deleted beyond this count. */
  maxTasks: number
}

export interface Settings {
  activeProvider: ProviderId
  providers: Record<ProviderId, ProviderSettings>
  agent: AgentSettings
  history: HistorySettings
}

export const DEFAULT_SETTINGS: Settings = {
  activeProvider: 'anthropic',
  providers: { anthropic: {}, openai: {}, gemini: {}, custom: {} },
  agent: {
    maxSteps: 40,
    maxImageWidth: 1280,
    maxImageHeight: 800,
    historyWindow: 12,
    settleTimeoutMs: 2500,
    hideWindowWhileRunning: true
  },
  history: {
    enabled: true,
    saveThumbnails: true,
    maxTasks: 200
  }
}

/** Allowed ranges for numeric settings. Values outside are rejected on save and reset on load. */
export const SETTING_LIMITS = {
  maxSteps: { min: 1, max: 200 },
  maxImageWidth: { min: 640, max: 2560 },
  maxImageHeight: { min: 400, max: 1600 },
  historyWindow: { min: 1, max: 50 },
  settleTimeoutMs: { min: 500, max: 10_000 },
  maxTasks: { min: 1, max: 1000 }
} as const

export interface KeyStatus {
  provider: ProviderId
  hasKey: boolean
  /** Last 4 characters only, for recognition. */
  hint?: string
  /** A key is stored but can't be decrypted (e.g. the OS keychain entry changed). Enter it again. */
  unreadable?: boolean
}

/** Whether keys can be stored on this computer at all. */
export interface KeyStoreStatus {
  available: boolean
  /** Why not, in words the user can act on. */
  reason?: string
}

export interface PermissionStatus {
  platformSupported: boolean
  platform: string
  accessibility: boolean
  screenRecording: boolean
  helperAvailable: boolean
  error?: string
}

// ---------- Agent runtime ----------

export type AgentStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'awaiting_confirmation'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'stopped'

export type StepOutcome = 'ok' | 'error' | 'rejected' | 'denied'

export interface Usage {
  inputTokens: number
  outputTokens: number
  requests: number
}

export interface StepRecord {
  index: number
  startedAt: number
  durationMs: number
  /** Normalized action name, e.g. "click". */
  action: string
  /** Human-readable description, e.g. 'click (512, 300)'. */
  detail: string
  reason: string
  outcome: StepOutcome
  error?: string
  screenChanged?: boolean
  /** Small JPEG data URL of the screen the model looked at. */
  thumbnail?: string
}

export interface TaskRecord {
  id: string
  goal: string
  provider: ProviderId
  model: string
  startedAt: number
  endedAt?: number
  status: AgentStatus
  summary?: string
  steps: StepRecord[]
  usage: Usage
}

/** A task without its steps, for the history list. */
export interface TaskSummary {
  id: string
  goal: string
  provider: ProviderId
  model: string
  startedAt: number
  endedAt?: number
  status: AgentStatus
  summary?: string
  stepCount: number
  usage: Usage
}

export interface ConfirmationRequest {
  id: string
  action: string
  detail: string
  reason: string
  why: string
}

export type AgentEvent =
  | { type: 'status'; status: AgentStatus; taskId?: string }
  | { type: 'task'; task: TaskRecord }
  | { type: 'step'; taskId: string; step: StepRecord }
  | { type: 'thinking'; taskId: string; phase: 'observing' | 'planning' | 'acting' | 'verifying'; message?: string }
  | { type: 'screen'; taskId: string; dataUrl: string }
  | { type: 'confirm'; taskId: string; request: ConfirmationRequest }
  | { type: 'done'; task: TaskRecord }
