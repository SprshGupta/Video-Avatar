"""Admin-authored guardrails for the policy discussion.

A guardrail is a plain-language rule the admin adds to constrain the avatar's
policy QUESTIONS (how/what it asks) and/or how the customer's ANSWERS are
graded. Enabled guardrails are injected into the relevant LLM prompts at
runtime (see app.services.guardrails.active_text)."""

from datetime import datetime, timezone
from enum import Enum

from pydantic import BaseModel, Field


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class GuardrailScope(str, Enum):
    """Which prompt(s) a guardrail applies to."""

    question = "question"  # governs how the avatar asks policy questions
    answer = "answer"  # governs how answers are graded
    both = "both"  # applies to both


class GuardrailCreate(BaseModel):
    scope: GuardrailScope = GuardrailScope.question
    text: str = Field(min_length=3, max_length=500)
    enabled: bool = True


class GuardrailUpdate(BaseModel):
    text: str | None = Field(default=None, min_length=3, max_length=500)
    enabled: bool | None = None
    scope: GuardrailScope | None = None


class Guardrail(BaseModel):
    id: str
    scope: GuardrailScope
    text: str
    enabled: bool = True
    created_at: str = Field(default_factory=_now)
    created_by: str | None = None
