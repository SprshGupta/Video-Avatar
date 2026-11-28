"""Application settings, loaded from environment / .env via pydantic-settings."""

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # --- Deployment environment ---
    # Set ENVIRONMENT=local in a dev .env; defaults to "production" so a deployed
    # server is NEVER treated as local unless explicitly told. Gate any
    # local-only / dev-only server behaviour on `settings.is_local`.
    ENVIRONMENT: str = "production"

    @property
    def is_local(self) -> bool:
        """True on a local/dev machine (ENVIRONMENT=local|dev|development)."""
        return self.ENVIRONMENT.strip().lower() in ("local", "dev", "development")

    # --- OpenAI (Phase 2) ---
    OPENAI_API_KEY: str = ""
    OPENAI_MODEL: str = "gpt-4o"
    # Conversational LLM used for document reading + policy questions/grading.
    # This is the OpenAI (api.openai.com) FALLBACK, used only when Azure OpenAI
    # below is not configured.
    OPENAI_CHAT_MODEL: str = "gpt-4o-mini"

    # --- Azure OpenAI (vision + chat): reads PAN/Aadhaar, builds the curated
    # policy questions, grades answers, OCR, face-match. This is the primary
    # path; api.openai.com above is the fallback.
    # instead of api.openai.com (e.g. when the OpenAI account is out of quota).
    # When AZURE_OPENAI_ENDPOINT is set, analyze_document / converse /
    # build_policy_brief / grade / ocr / face-match all use Azure OpenAI. The
    # `model=` argument then becomes the DEPLOYMENT name, not the model id.
    AZURE_OPENAI_ENDPOINT: str = ""  # e.g. https://<res>.openai.azure.com
    AZURE_OPENAI_API_KEY: str = ""  # falls back to the Voice Live key
    AZURE_OPENAI_API_VERSION: str = "2024-10-21"
    AZURE_OPENAI_VISION_DEPLOYMENT: str = ""  # gpt-4o deployment (docs/OCR/face)
    AZURE_OPENAI_CHAT_DEPLOYMENT: str = ""  # chat deployment (converse/brief/grade)

    @property
    def azure_openai_key(self) -> str:
        return self.AZURE_OPENAI_API_KEY or self.azure_voice_live_key

    @property
    def use_azure_openai(self) -> bool:
        # Require a deployment name too, so an endpoint without one can't
        # half-enable Azure mode and send an empty model= (which would 404).
        return bool(
            self.AZURE_OPENAI_ENDPOINT
            and self.azure_openai_key
            and self.AZURE_OPENAI_VISION_DEPLOYMENT
        )

    @property
    def vision_model(self) -> str:
        """Deployment name (Azure) or model id (OpenAI) for vision calls."""
        return (
            self.AZURE_OPENAI_VISION_DEPLOYMENT
            if self.use_azure_openai
            else self.OPENAI_MODEL
        )

    @property
    def chat_model(self) -> str:
        """Deployment name (Azure) or model id (OpenAI) for chat calls. Falls
        back to the vision deployment so one gpt-4o deployment can serve both."""
        if self.use_azure_openai:
            return (
                self.AZURE_OPENAI_CHAT_DEPLOYMENT
                or self.AZURE_OPENAI_VISION_DEPLOYMENT
            )
        return self.OPENAI_CHAT_MODEL

    # --- HeyGen / LiveAvatar (Phase 3) ---
    LIVEAVATAR_API_KEY: str = ""
    LIVEAVATAR_API_URL: str = "https://api.liveavatar.com"
    # Avatar visual — swap to change the presenter. The voice is Azure Voice
    # Live's (fed via repeatAudio), so no HeyGen voice id is needed.
    LIVEAVATAR_AVATAR_ID: str = ""
    # LITE mode: we drive every line; HeyGen never runs an LLM.
    LIVEAVATAR_MODE: str = "LITE"
    # Sandbox = free dev tier (1 concurrent, 2-min cap). Set false for production.
    LIVEAVATAR_IS_SANDBOX: bool = True
    LIVEAVATAR_MAX_SESSION_DURATION: int = 120  # seconds; LiveAvatar's API caps it at 120

    # --- Avatar pool: one is chosen at RANDOM per session (1 male + 2 female).
    # Fill the IDs from your HeyGen/LiveAvatar dashboard. The chosen avatar's
    # GENDER selects a matching Azure Voice Live voice (male avatar -> male
    # voice). If none are set, the single LIVEAVATAR_AVATAR_ID is used (female).
    # Defaults are public LiveAvatar avatars (not secrets); override in .env.
    AVATAR_MALE_ID: str = "dc2935cf-5863-4f08-943b-c7478aea59fb"  # Silas customer support
    AVATAR_FEMALE_1_ID: str = "65f9e3c9-d48b-4118-b73a-4ae2e3cbb8f0"  # June HR
    AVATAR_FEMALE_2_ID: str = "073b60a9-89a8-45aa-8902-c358f64d2852"  # Katya Sitting

    @property
    def avatar_pool(self) -> list[dict]:
        """Avatars to randomly pick from (id + gender). Falls back to the single
        configured avatar. Gender drives the matching Azure voice."""
        pool: list[dict] = []
        if self.AVATAR_MALE_ID:
            pool.append({"id": self.AVATAR_MALE_ID, "gender": "male"})
        if self.AVATAR_FEMALE_1_ID:
            pool.append({"id": self.AVATAR_FEMALE_1_ID, "gender": "female"})
        if self.AVATAR_FEMALE_2_ID:
            pool.append({"id": self.AVATAR_FEMALE_2_ID, "gender": "female"})
        if not pool:
            pool.append({"id": self.LIVEAVATAR_AVATAR_ID, "gender": "female"})
        return pool

    # Language the avatar speaks (Voice Live voice + policy questions). Keep in
    # sync with the frontend's NEXT_PUBLIC_ASSISTANT_LANG. "hi-IN" | "en-IN".
    ASSISTANT_LANGUAGE: str = "hi-IN"

    @property
    def assistant_language_name(self) -> str:
        return "Hindi" if (self.ASSISTANT_LANGUAGE or "en").lower().startswith("hi") else "English"

    # --- Azure Voice Live (credentials only) ---
    # Everything else (model, voices, VAD/EOU tuning) lives in the single
    # source of truth: app/pipecat/azure_voicelive_config.py.
    #
    # Resource host (no scheme/path), e.g. "my-res.services.ai.azure.com" or
    # "my-res.cognitiveservices.azure.com". Blank => Voice Live disabled.
    AZURE_VOICE_LIVE_ENDPOINT: str = ""
    AZURE_VOICE_LIVE_KEY: str = ""
    # Realtime model to request. Blank uses the default in
    # app/pipecat/azure_voicelive_config.py. Kept env-driven because different
    # Azure resource types expose different realtime models, and a deployment
    # that cannot change it has no way to recover from a mismatch except a
    # redeploy.
    AZURE_VOICE_LIVE_MODEL: str = ""

    @property
    def azure_voice_live_key(self) -> str:
        return self.AZURE_VOICE_LIVE_KEY

    @property
    def voice_live_enabled(self) -> bool:
        return bool(self.AZURE_VOICE_LIVE_ENDPOINT and self.azure_voice_live_key)

    # --- PIVC (Pre-Issuance Verification Call) ---
    # DEMO ONLY. The verification call's OTP step accepts this fixed code so the
    # flow can be exercised end to end without an SMS/WhatsApp gateway. Replace
    # with a real one-time-code service before any production use: a fixed code
    # verifies nothing.
    PIVC_DEMO_OTP: str = "123456"

    # --- Data stores ---
    MONGO_URI: str = "mongodb://localhost:27017"
    MONGO_DB_NAME: str = "snapkyc"
    REDIS_URL: str = "redis://localhost:6379/0"

    # Rate limit: max /analyze calls per session before a 429 (cost/abuse guard).
    ANALYZE_RATE_LIMIT: int = 15
    # How long a session's live state + rate-limit counter live in Redis.
    SESSION_TTL_SECONDS: int = 3600
    # Cap document retries before routing to MANUAL_REVIEW.
    MAX_DOCUMENT_ATTEMPTS: int = 3

    # --- Auth (accounts / login) ---
    # CHANGE THIS in production (any long random string). Signs JWT session tokens.
    AUTH_SECRET: str = "dev-only-change-me-please-0123456789abcdef"
    AUTH_TOKEN_TTL_HOURS: int = 720  # 30 days

    # --- Super-admin (seeded on startup; CHANGE in production via .env) ---
    ADMIN_EMAIL: str = "admin@snapkyc.ai"
    ADMIN_PASSWORD: str = "admin12345"
    # Max size (MB) for an uploaded policy document.
    MAX_UPLOAD_MB: int = 50

    # --- Persistent report storage ---
    # Master key for encrypting stored report images. CHANGE in production; a real
    # value should be 32+ random bytes (base64 or hex). Demo default is insecure.
    REPORT_MASTER_KEY: str = "dev-report-key-change-me-32bytes-minimum!!"
    # Where encrypted image blobs are written on the local machine (demo).
    # Swap to S3/MinIO later by changing REPORT_STORAGE_BACKEND.
    REPORT_STORAGE_BACKEND: str = "local"  # "local" | "s3" (s3 TODO)
    REPORT_STORE_DIR: str = "report_store"

    # --- CORS: comma-separated allowed browser origins ---
    CORS_ORIGINS: str = "http://localhost:3000,https://localhost:3000"

    @property
    def cors_origins_list(self) -> list[str]:
        return [o.strip() for o in self.CORS_ORIGINS.split(",") if o.strip()]


settings = Settings()
