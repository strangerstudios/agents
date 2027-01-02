/**
 * Centralized app configuration.
 * All runtime values read from environment variables.
 * Set these in .env (Next.js auto-loads .env.local in dev).
 */

export type AuthMode = "email-only" | "magic-link" | "google" | "cloudflare-access";

// Known-insecure dev fallback. Production must set STRANGER_AGENTS_JWT_SECRET —
// a guessable session secret turns "email invite-only" into "anyone is admin".
const DEV_JWT_SECRET_FALLBACK = "agents-jwt-secret-change-in-prod";
// Skipped during `next build` (NEXT_PHASE) — a build shouldn't need the runtime
// signing secret; server.mjs fail-closes before listening.
const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";
const isProduction = process.env.NODE_ENV === "production" && !isBuildPhase;
const insecureSecrets = new Set([DEV_JWT_SECRET_FALLBACK, "change-me-in-prod"]);
const rawSecret = process.env.STRANGER_AGENTS_JWT_SECRET || "";
if (isProduction && (insecureSecrets.has(rawSecret) || rawSecret.length < 32)) {
  throw new Error(
    "STRANGER_AGENTS_JWT_SECRET must be set to a strong random value in production " +
    "(32+ characters). Generate one with: openssl rand -base64 32",
  );
}

export const appConfig = {
  name: process.env.APP_NAME || "Stranger Agents",
  url: process.env.STRANGER_AGENTS_URL || "http://localhost:3017",
  jwtSecret: process.env.STRANGER_AGENTS_JWT_SECRET || DEV_JWT_SECRET_FALLBACK,

  auth: {
    // "email-only" — enter email, instant session (no verification)
    // "magic-link" — enter email, click link in inbox
    // "google" — Google OAuth (restrict to specific domains and/or emails)
    // "cloudflare-access" — verify the Cloudflare Access JWT and use its email claim
    mode: (process.env.AUTH_MODE || "email-only") as AuthMode,

    // Google OAuth settings (required when AUTH_MODE=google)
    googleClientId: process.env.GOOGLE_CLIENT_ID || "",
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    // Comma-separated list of allowed Google Workspace domains (empty = any domain)
    googleAllowedDomains: process.env.GOOGLE_ALLOWED_DOMAINS || "",
    // Comma-separated list of allowed Google emails (empty = no exact-email filter;
    // when combined with GOOGLE_ALLOWED_DOMAINS, both must match)
    googleAllowedEmails: process.env.GOOGLE_ALLOWED_EMAILS || "",

    // Cloudflare Access settings (required when AUTH_MODE=cloudflare-access)
    cloudflareAccessTeamDomain: process.env.CF_ACCESS_TEAM_DOMAIN || "",
    cloudflareAccessAudience: process.env.CF_ACCESS_AUD || "",
  },

  email: {
    // Email provider: "ses" or "resend"
    provider: (process.env.EMAIL_PROVIDER || "ses") as "ses" | "resend",
    fromAddress: process.env.EMAIL_FROM_ADDRESS || "noreply@localhost",
    fromName: process.env.EMAIL_FROM_NAME || process.env.APP_NAME || "Stranger Agents",
    // AWS SES settings
    awsSesRegion: process.env.AWS_SES_REGION || "us-east-1",
    awsSesAccessKeyId: process.env.AWS_SES_ACCESS_KEY_ID || "",
    awsSesSecretAccessKey: process.env.AWS_SES_SECRET_ACCESS_KEY || "",
    // Resend settings
    resendApiKey: process.env.RESEND_API_KEY || "",
  },

  llm: {
    // Anthropic (Claude models)
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
    // OpenAI (GPT models)
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    // Composer dictation (feature chat.dictation); empty uses lib/transcribe's default
    openaiTranscribeModel: process.env.OPENAI_TRANSCRIBE_MODEL || "",
    // Inline Voice Mode live streaming transcription (feature chat.voice); allowlisted in lib/voice-realtime.ts
    openaiRealtimeTranscribeModel: process.env.OPENAI_REALTIME_TRANSCRIBE_MODEL || "",
    openaiRealtimeTranscribeLanguage: process.env.OPENAI_REALTIME_TRANSCRIBE_LANGUAGE || "",
    // Inline Voice Mode live speech-to-speech (feature chat.voice); allowlisted in lib/voice-realtime.ts
    openaiRealtimeLiveModel: process.env.OPENAI_REALTIME_LIVE_MODEL || "",
    openaiRealtimeLiveVoice: process.env.OPENAI_REALTIME_LIVE_VOICE || "",
    openaiRealtimeLiveTranscribeModel: process.env.OPENAI_REALTIME_LIVE_TRANSCRIBE_MODEL || "",
    openaiRealtimeLiveDailyMinutes: Number(process.env.OPENAI_REALTIME_LIVE_DAILY_MINUTES || 120),
    // Opt-in GPT-Live 1.2 speech+video engine (/api/voice/live/session); allowlisted in lib/voice-live-engine.ts
    openaiLiveModel: process.env.OPENAI_LIVE_MODEL || "",
    openaiLiveVoice: process.env.OPENAI_LIVE_VOICE || "",
    // Inline Voice Mode TTS (feature chat.voice); defaults to Gemini TTS, or OpenAI-compatible /v1/audio/speech & xAI /v1/tts
    voiceTtsBaseUrl: process.env.VOICE_TTS_BASE_URL || "",
    voiceTtsApiKey: process.env.VOICE_TTS_API_KEY || "",
    voiceTtsModel: process.env.VOICE_TTS_MODEL || "",
    voiceTtsVoice: process.env.VOICE_TTS_VOICE || "",
    voiceTtsFormat: process.env.VOICE_TTS_FORMAT || "",
    voiceTtsLanguage: process.env.VOICE_TTS_LANGUAGE || "",
    voiceTtsAgentVoices: process.env.VOICE_TTS_AGENT_VOICES || "",
    // Optional path override for declarative custom DSP voice presets (defaults to config/voice-presets.json)
    voicePresetsPath: process.env.VOICE_PRESETS_PATH || "",
    // Google AI (Gemini models)
    googleAiApiKey: process.env.GOOGLE_AI_API_KEY || "",
    geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_API_KEY || "",
    // Optional OpenAI-compatible provider (custom endpoints)
    openaiCompatibleBaseUrl: process.env.OPENAI_COMPATIBLE_BASE_URL || "",
    openaiCompatibleApiKey: process.env.OPENAI_COMPATIBLE_API_KEY || "",
    openaiCompatibleProviderName:
      process.env.OPENAI_COMPATIBLE_PROVIDER_NAME || "openai-compatible",
    // AutoHub connection
    autohubBaseUrl: process.env.AUTOHUB_BASE_URL || "",
    autohubApiKey: process.env.AUTOHUB_API_KEY || "",
  },

  paths: {
    // Root data directory: DB, uploads, context cache
    dataDir: process.env.DATA_DIR || ".data",
    // Optional: local source repos accessible via file tools
    reposDir: process.env.REPOS_DIR || "",
    // Optional: file the addIdea tool appends to. Empty = <dataDir>/IDEAS.md.
    ideasPath: process.env.STRANGER_AGENTS_IDEAS_PATH || "",
    // Optional: crier/notification service directory
    crierDir: process.env.CRIER_DIR || "",
    // Optional: SQLite message-history DB for the searchMessages/getRecentMessages
    // tools (build one with plugins/gateway/scripts/export-shared-messages.mjs).
    // Empty = message tools disabled.
    messageSearchDb: process.env.STRANGER_AGENTS_MESSAGE_SEARCH_DB || "",
    // Optional: file inbox destination directory. When set, the dashboard shows
    // a file-drop widget and uploads land here. Relative paths resolve against
    // the app working directory (e.g. "./file-inbox" → the gitignored repo folder).
    // Empty = feature disabled.
    fileInboxDir:
      process.env.STRANGER_AGENTS_FILE_INBOX_DIR ||
      process.env.STRANGER_AGENTS_DROPBOX_DIR ||
      "",
    // Max single-file upload size for the file inbox, in megabytes.
    fileInboxMaxMb: Number(
      process.env.STRANGER_AGENTS_FILE_INBOX_MAX_MB ||
      process.env.STRANGER_AGENTS_DROPBOX_MAX_MB ||
      100,
    ),
  },

  personality: {
    // Directory containing *.md files concatenated into system prompt identity section.
    // Files sorted alphabetically (use 01-, 02- prefixes to control order).
    // Empty = generic assistant.
    dir: process.env.PERSONALITY_DIR || "",
    // Optional context cache (JSON with { formatted: string }) — injected as baseline context
    contextCachePath: process.env.CONTEXT_CACHE_PATH || "",
    // Optional team roster JSON (lib/team-roster.ts) listed in the chat prompt so
    // the agent knows who's who. Empty = no roster.
    teamRosterPath: process.env.TEAM_ROSTER_PATH || "",
  },

  // Comma-separated list of emails that always get admin role on login
  adminEmails: process.env.STRANGER_AGENTS_ADMIN_EMAILS || "",

  // Per-capability email allowlists. Each entry is a comma-separated list of
  // emails that get that capability granted on login. Env grants only add
  // capabilities — they never remove ones already in the DB, so a future
  // admin UI can layer manual grants on top without env sync clobbering.
  capabilities: {
    manageFeeds: process.env.STRANGER_AGENTS_FEEDS_MANAGERS || "",
  },

  memory: {
    // AutoMem service for semantic memory recall
    endpoint: process.env.AUTOMEM_ENDPOINT || "http://127.0.0.1:8001",
    apiKey: process.env.AUTOMEM_API_KEY || "",
    // Optional comma-separated tag filter for memory recall (e.g. "my-agent")
    tags: process.env.AUTOMEM_TAGS || "",
  },
} as const;
