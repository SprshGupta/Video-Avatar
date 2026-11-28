"""All customer-facing script text and LLM instructions live in this package.

Nothing here talks to a model, a socket or a database — it is pure content plus
the builders that turn that content into instructions. Keeping it separate means
the wording can be reviewed by compliance without reading pipeline code, and a
wording change never risks touching transport or state-machine logic.

  pivc_script.py  the Pre-Issuance Verification Call script: steps, verification
                  questions, product questions and their scripted challenge
                  responses, held as data
  builders.py     turns that data into the per-step system instructions the
                  voice model runs on
"""

from app.prompts.pivc_script import (
    PIVC_STEPS,
    PRODUCT_QUESTIONS,
    VERIFICATION_QUESTIONS,
    PivcStep,
    ProductQuestion,
    VerificationQuestion,
    greeting_for_hour,
)

__all__ = [
    "PIVC_STEPS",
    "PRODUCT_QUESTIONS",
    "VERIFICATION_QUESTIONS",
    "PivcStep",
    "ProductQuestion",
    "VerificationQuestion",
    "greeting_for_hour",
]
