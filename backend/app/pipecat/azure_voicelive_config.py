"""Central Azure Voice Live configuration for SnapKYC.

Modelled on agent-indigo/pipeline_factory.py::_build_azure_voicelive: one
builder that returns a fully-configured AzureVoiceLiveLLMService. Every
tunable comes from settings (.env) — no magic numbers here, so tuning
VAD/EOU/voice/language never requires a code change.
"""

from __future__ import annotations

from azure.core.credentials import AzureKeyCredential
from loguru import logger

from app.config import settings
from app.pipecat.azure_voicelive import (
    AzureVoiceLiveLLMService,
    InputParams,
)

# ---- Azure Voice Live config (single source of truth) ---------------------
# .env carries ONLY credentials (endpoint + key); everything else is a code
# constant here so tuning is visible in one file and requires a redeploy —
# no drift between environments from someone editing .env.

# Realtime model. Env-driven with this as the default: different Azure
# resources expose different realtime models ("gpt-realtime" needs a Foundry
# resource, "gpt-4.1" works on a Speech/AI Services one), and hardcoding it
# meant a deployment that set AZURE_VOICE_LIVE_MODEL was silently overridden -
# so an environment could fail to connect with no way to correct it short of a
# redeploy.
DEFAULT_MODEL = "gpt-4.1"


def resolve_model() -> str:
    """The realtime model to request, from settings or the default above."""
    return (settings.AZURE_VOICE_LIVE_MODEL or "").strip() or DEFAULT_MODEL

# Azure DragonHD (multilingual, high-quality) — one voice per avatar gender.
# DragonHD handles Hindi + English natively so we don't split by language.
# We have 3 avatars in the pool (1 male + 2 female); the two female voices
# below let us later distinguish them per-avatar if we want to plumb identity
# through — today they collapse to AVATAR_FEMALE_VOICE.
AVATAR_MALE_VOICE     = "en-IN-Arjun:DragonHDLatestNeural"
AVATAR_FEMALE_VOICE   = "en-IN-Meera:DragonHDLatestNeural"   # default female
AVATAR_FEMALE_VOICE_2 = "en-IN-Neerja:DragonHDLatestNeural"  # reserved for the 2nd female avatar (unused for now)
# en-IN-Meera:DragonHDLatestNeural
# en-IN-Aarti:DragonHDLatestNeural
def resolve_voice(language: str | None, gender: str | None) -> str:
    """Pick a hardcoded Azure voice by gender. Male avatar -> male voice;
    anything else -> the default female voice. `language` is accepted for
    signature stability (DragonHD is multilingual, so it's ignored)."""
    del language  # kept in the signature so callers don't need to change
    if str(gender or "").lower().startswith("m"):
        return AVATAR_MALE_VOICE
    return AVATAR_FEMALE_VOICE


def build_azure_voice_live(
    *,
    system_prompt: str,
    tools: list[dict] | None = None,
    language: str | None = None,
    gender: str | None = None,
) -> AzureVoiceLiveLLMService:
    """Construct the AzureVoiceLiveLLMService with SnapKYC's tuned params.

    `system_prompt` is the assistant persona + policy grounding built by
    services/voice_live (kept there so all instruction copy lives in one place).
    `tools` is a list of Azure function-tool dicts (e.g. finish_discussion)."""
    effective_language = language or settings.ASSISTANT_LANGUAGE
    effective_gender = gender or "female"
    voice = resolve_voice(effective_language, effective_gender)
    logger.info(
        "AzureVoiceLive voice resolved: {} (language={}, gender={}, model={})",
        voice,
        effective_language,
        effective_gender,
        resolve_model(),
    )

    # Only the params we explicitly need are set; everything else uses the
    # plugin's defaults (which happen to match HeyGen: pcm16 @ 24kHz on both
    # sides). VAD/EOU thresholds, phrase lists, transcription language are all
    # plugin defaults — re-add them here later if a real tuning need shows up.
    return AzureVoiceLiveLLMService(
        endpoint=settings.AZURE_VOICE_LIVE_ENDPOINT,
        credential=AzureKeyCredential(settings.azure_voice_live_key),
        model=resolve_model(),
        voice=voice,
        instructions=system_prompt,
        tools=tools or [],
        params=InputParams(
            echo_cancellation=True,
            echo_cancellation_type="server_echo_cancellation",
            noise_reduction=True,
            noise_reduction_type="azure_deep_noise_suppression",
            turn_detection_type="azure_semantic_vad_multilingual",
            enable_input_transcription=True,
            transcription_model="azure-speech",
            # Comma-separated list = Azure auto-detects per utterance, so
            # code-mixed Hinglish KYC speech ("Sir, mera premium 12000 hai")
            # transcribes correctly regardless of which language dominates.
            transcription_language="hi-IN,en-IN",
        ),
    )
