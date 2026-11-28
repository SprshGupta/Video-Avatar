"""Turns the PIVC script data into the instructions the voice model runs on.

One builder per phase, because the model needs a DIFFERENT contract in each:

  build_scripted_instructions()      read this line verbatim, add nothing
  build_verification_instructions()  ask identity questions, stop at two correct
  build_product_qa_instructions()    confirm declarations, handle disputes with
                                     the scripted response, never improvise

Everything these produce comes from `pivc_script`; no customer-facing wording is
authored here. That split is deliberate — compliance reviews the script file,
engineering reviews this one.
"""

from __future__ import annotations

from app.prompts.pivc_script import (
    PRODUCT_QUESTIONS,
    UNLISTED_DISPUTE_RESPONSE,
    VERIFICATION_QUESTIONS,
    VERIFICATION_REQUIRED_CORRECT,
    PivcStep,
    ProductQuestion,
)


class MissingScriptField(KeyError):
    """A step or question needed a context value the caller did not supply.

    Raised instead of rendering a literal "{annual_premium}" to the customer.
    """


#: Placeholders allowed to render empty. The gender-derived forms of address are
#: blank when gender is unknown, because guessing it would misgender a real
#: customer on a recorded call - the line then simply reads without a title.
OPTIONAL_FIELDS = frozenset({"honorific", "title"})


def _squeeze(text: str) -> str:
    """Tidy the spacing left behind by an omitted optional placeholder.

    "Good Afternoon . My name is" -> "Good Afternoon. My name is"
    """
    for bad, good in ((" .", "."), (" ,", ","), (" ?", "?"), ("  ", " ")):
        while bad in text:
            text = text.replace(bad, good)
    return text.strip()


def render(step: PivcStep, context: dict) -> str:
    """Render a step's spoken line, failing loudly on a missing REQUIRED value."""
    missing = [
        f
        for f in step.fields
        if f not in OPTIONAL_FIELDS and not str(context.get(f, "")).strip()
    ]
    if missing:
        raise MissingScriptField(
            f"step {step.number} ({step.name}) needs {', '.join(sorted(missing))}"
        )
    filled = {f: context.get(f, "") for f in step.fields}
    return _squeeze(step.script.format(**filled))


def render_question(question: ProductQuestion, context: dict) -> str:
    """Render a product question's statement, failing loudly on a missing value."""
    missing = [f for f in question.fields if not str(context.get(f, "")).strip()]
    if missing:
        raise MissingScriptField(
            f"question {question.id} needs {', '.join(sorted(missing))}"
        )
    return question.statement.format(**context)


# --------------------------------------------------------------------------

_VERBATIM_RULES = (
    "READ-ALOUD RULES (STRICT):\n"
    "1. Speak the line WORD FOR WORD. Keep every name, number, date, amount and "
    "product name exactly as written.\n"
    "2. Do NOT paraphrase, translate, abbreviate, expand or 'clean up' the "
    "wording, and do NOT add greetings, sign-offs or fillers.\n"
    "3. Never mention that you were given a script, and never say the words "
    "'script' or 'verbatim'.\n"
    "4. This is a regulated verification call. The wording protects both the "
    "customer and the insurer, so changing it is never acceptable — not even to "
    "sound more natural."
)


def build_scripted_instructions(step: PivcStep, context: dict) -> str:
    """Instructions for a step the application drives: say this, nothing else."""
    line = render(step, context)
    parts = [_VERBATIM_RULES, f"Say exactly this and nothing else:\n\n{line}"]
    if step.guidance:
        parts.append(f"THEN STOP AND WAIT. {step.guidance}")
    return "\n\n".join(parts)


def build_verification_instructions(
    context: dict, questions=None, guardrails: str = ""
) -> str:
    """Instructions for the identity-verification step (any two must clear).

    `questions` defaults to every identity question, but callers should pass the
    subset we hold an expected answer for - asking one we cannot judge would be
    theatre. The expected values ARE included so the reply can be scored, with
    an explicit rule never to speak or hint at them.
    """
    questions = questions if questions is not None else VERIFICATION_QUESTIONS
    lines = []
    for q in sorted(questions, key=lambda q: q.priority):
        entry = f"{q.priority}. {q.prompt}"
        if q.note:
            entry += f"\n   ({q.note})"
        expected = context.get(q.checks)
        if expected:
            entry += f"\n   EXPECTED ANSWER (never say this aloud): {expected}"
        lines.append(entry)

    parts = [_VERBATIM_RULES]
    # Admin guardrails sit ABOVE the questions and are labelled highest
    # priority by the store, so a rule can suppress a question the script would
    # otherwise ask.
    if guardrails:
        parts.append(guardrails)
    parts.extend(
        [
            "IDENTITY VERIFICATION.\n"
            f"Ask the questions below IN PRIORITY ORDER until "
            f"{VERIFICATION_REQUIRED_CORRECT} of them have been answered "
            "correctly, then stop. Ask exactly ONE question per turn and wait "
            "for the answer.\n"
            "Do NOT reveal the expected answer, do NOT hint at it, and do NOT "
            "read the answer back before the customer has given it. If an "
            "answer is wrong, do not say what the correct value is — move to "
            "the next question.",
            "QUESTIONS:\n" + "\n".join(lines),
            "The application decides whether an answer was correct and tells "
            "you when to move on. Never announce that verification has passed "
            "or failed on your own.",
        ]
    )
    return "\n\n".join(parts)


def build_product_qa_instructions(
    context: dict, questions=PRODUCT_QUESTIONS, guardrails: str = ""
) -> str:
    """Instructions for the product declaration questions.

    The customer confirms or disputes each declaration. A dispute is NOT a wrong
    answer — it is a signal to stop and read the scripted response, which tells
    the customer not to confirm and to get the record corrected.
    """
    blocks = []
    for i, q in enumerate(questions, 1):
        block = [f"{i}. {render_question(q, context)}"]
        for ch in q.challenges:
            examples = " / ".join(f'"{s}"' for s in ch.customer_says)
            block.append(
                f"   IF THE CUSTOMER DISPUTES THIS (e.g. {examples}), reply "
                f"with EXACTLY:\n   \"{ch.agent_response}\""
            )
        blocks.append("\n".join(block))

    parts = [_VERBATIM_RULES]
    # Guardrails apply here too. NOTE the tension: these declarations are
    # regulatory copy, so a rule that suppresses one narrows a mandated
    # disclosure. That is why the router logs every guardrail active on a PIVC
    # call rather than applying them silently.
    if guardrails:
        parts.append(guardrails)
    parts.extend(
        [
            "PRODUCT CONFIRMATION.\n"
            "Read each declaration below to the customer ONE AT A TIME, in "
            "order, and wait for their reply. There are exactly three things "
            "they can do, and each has one correct handling:\n"
            "\n"
            "(a) THEY CONFIRM IT ('yes', 'that's right', 'correct'). "
            "Acknowledge in at most one short clause ('Thank you') and read the "
            "NEXT declaration. Do not elaborate.\n"
            "\n"
            "(b) THEY DISPUTE IT AND THE DECLARATION LISTS THAT DISPUTE. Reply "
            "with that declaration's scripted response WORD FOR WORD, then move "
            "on to the next declaration. Match on MEANING, not on the exact "
            "phrasing of the example — 'that's not my job' matches an "
            "occupation dispute.\n"
            "\n"
            "(c) THEY DISPUTE IT AND NO SCRIPTED RESPONSE COVERS IT, or they "
            "raise something else about their policy. Reply with EXACTLY:\n"
            f'"{UNLISTED_DISPUTE_RESPONSE}"\n'
            "Then move on. NEVER improvise a different answer on this call.\n"
            "\n"
            "A DISPUTE IS NOT A FAILURE and it does not end the call — read the "
            "response, then continue with the remaining declarations. Never "
            "argue, never agree that the record is wrong, never promise that "
            "anything will be corrected, and never invent or guess a value.\n"
            "You must not tell the customer their policy is confirmed, issued, "
            "approved or verified — the application decides that.",
            "DECLARATIONS:\n\n" + "\n\n".join(blocks),
            "After the last declaration, stop and wait. The application moves "
            "the call on.",
        ]
    )
    return "\n\n".join(parts)
