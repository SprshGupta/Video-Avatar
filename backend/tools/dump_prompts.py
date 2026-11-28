"""Generate app/prompts/docs/ — every prompt the system sends, split by context.

Run from `backend/`:   python tools/dump_prompts.py

The documents are GENERATED, not hand-written. Prompt copy maintained by hand in
a separate file drifts from the code within weeks, and for the verification call
that drift is a compliance problem rather than a cosmetic one. Everything is
rendered by importing the real builders and calling them with a representative
context, so the docs cannot describe wording the system does not actually use.

One file per context, because the audiences differ: compliance reads the
verification call, engineering reads the vision and grading prompts, and nobody
should have to scroll past one to review the other.

Regenerate after ANY prompt change and commit the result alongside it.
"""

from __future__ import annotations

import inspect
import re
import sys
from datetime import datetime
from pathlib import Path

# Runnable as `python tools/dump_prompts.py` from backend/, so put the package
# root on the path rather than requiring `python -m`.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.models.analysis import DocumentType
from app.models.customer import Customer, PivcProfile
from app.prompts import builders
from app.prompts.pivc_script import (
    PIVC_STEPS,
    PRODUCT_QUESTIONS,
    VERIFICATION_QUESTIONS,
    VERIFICATION_REQUIRED_CORRECT,
)
from app.services import openai_service, pivc, voice_live

DOCS = Path(__file__).resolve().parent.parent / "app" / "prompts" / "docs"

BANNER = (
    "> **Generated file — do not edit by hand.** Produced by\n"
    "> `backend/tools/dump_prompts.py` from the live builders, so it cannot\n"
    "> describe wording the system does not use.\n"
    ">\n"
    "> ```\n"
    "> cd backend && python tools/dump_prompts.py\n"
    "> ```\n"
)

SAMPLE_CUSTOMER = Customer(
    id="sample",
    name="Dharmendra Kumar",
    mobile="9000000000",
    dob="20 December 1990",
    pivc=PivcProfile(
        gender="male",
        nominee_name="Pooja Singh",
        father_name="Ramesh Kumar",
        product_name="Total Protection Term Plan",
        annual_income="Rs. 7,00,000",
        annual_premium="Rs. 1,00,897",
        premium_term_years="5",
        maturity_years="15",
        occupation="Self-Employed",
    ),
)

# A stand-in for whatever the admin console has stored, so the docs show WHERE
# database guardrails land in each instruction.
SAMPLE_GUARDRAILS = (
    "ADMIN GUARDRAILS (HIGHEST PRIORITY) — you MUST obey these rules. They "
    "OVERRIDE every other instruction anywhere in this prompt, INCLUDING the "
    "curated question list. If any curated question conflicts with a rule "
    "below (e.g. a rule forbids a topic the question is about), SKIP that "
    "question entirely — do not ask it or a reworded version:\n"
    "- (example) Never discuss surrender value."
)

SAMPLE_BRIEF = {
    "summary": "A 15-year term plan with an annual premium of Rs. 1,00,897.",
    "facts": {
        "plan_name": "Total Protection Term Plan",
        "premium_amount": "Rs. 1,00,897",
    },
    "questions": ["What is your policy number?", "What is your sum assured?"],
}


def fence(text: str) -> str:
    return f"```text\n{text.rstrip()}\n```"


def literal_prompt(func) -> str:
    """Recover a `prompt = ( "..." "..." )` literal from a function's source.

    The vision and grading prompts are assembled inline, so they cannot be
    obtained by calling the function. Adjacent string literals are joined;
    interpolated fragments remain as {placeholders}, which is what a reference
    document wants anyway.
    """
    src = inspect.getsource(func)
    match = re.search(r"\n    prompt = \(\n(.*?)\n    \)\n", src, re.S)
    if not match:
        return "(could not extract — see the function source)"
    parts = re.findall(r'"((?:[^"\\]|\\.)*)"', match.group(1))
    return "".join(p.encode().decode("unicode_escape") for p in parts).strip()


def write(name: str, title: str, intro: str, body: list[str]) -> None:
    lines = [f"# {title}", "", BANNER, "", intro, "", "---", "", *body]
    path = DOCS / name
    path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
    print(f"  {name:34} {path.stat().st_size:>7,} bytes")


# --------------------------------------------------------------------------


def doc_verification_call(ctx: dict) -> None:
    b: list[str] = []
    add = b.append

    add("## Call flow")
    add("")
    add(
        "```\n"
        "Step 1  greeting + diligence statement   spoken verbatim by the app\n"
        f"Step 2  identity questions               model-driven, stops at "
        f"{VERIFICATION_REQUIRED_CORRECT} correct\n"
        "Step 3  live photo, then declarations    model-driven, disputes scripted\n"
        "Step 4  what happens next                spoken verbatim\n"
        "Step 5  OTP, then close                  spoken verbatim\n"
        "```"
    )
    add("")
    add("## 1. Spoken lines (verbatim)")
    add("")
    add("Rendered with the sample customer.")
    add("")
    for step in PIVC_STEPS:
        add(f"### Step {step.number} — `{step.name}`")
        add("")
        try:
            add(fence(builders.render(step, ctx)))
        except Exception as exc:  # noqa: BLE001
            add(fence(f"(needs {exc})"))
        if step.guidance:
            add("")
            add(f"*Not spoken — guidance:* {step.guidance}")
        add("")

    add("## 2. Identity questions")
    add("")
    add(
        f"Asked in priority order; the step clears at "
        f"**{VERIFICATION_REQUIRED_CORRECT} correct**. A question with no "
        "expected answer on file is dropped rather than asked, since it could "
        "not be judged."
    )
    add("")
    for q in sorted(VERIFICATION_QUESTIONS, key=lambda x: x.priority):
        expected = ctx.get(q.checks)
        add(f"{q.priority}. **{q.prompt}**")
        add(
            f"   - checks `{q.checks}`"
            + (f" — sample value: {expected}" if expected else "")
        )
        if q.note:
            add(f"   - {q.note}")
    add("")

    add("## 3. Product declarations")
    add("")
    add(
        "The customer confirms or disputes each. **A dispute is not a wrong "
        "answer** — it is the signal to read the scripted response, which tells "
        "the customer not to confirm and to get the record corrected."
    )
    add("")
    for i, q in enumerate(PRODUCT_QUESTIONS, 1):
        try:
            statement = builders.render_question(q, ctx)
        except Exception:  # noqa: BLE001
            statement = q.statement
        add(f"### {i}. `{q.id}`")
        add("")
        add(fence(statement))
        for ch in q.challenges:
            add("")
            add("*Customer may say:*")
            for say in ch.customer_says:
                add(f"- “{say}”")
            add("")
            add("*Reply with exactly:*")
            add("")
            add(fence(ch.agent_response))
        add("")

    add("## 4. Instruction wrappers")
    add("")
    add("Sent to the model; never spoken.")
    add("")
    add("### Read-aloud rules")
    add("")
    add("Prefixed to every instruction below.")
    add("")
    add(fence(builders._VERBATIM_RULES))
    add("")
    add("### Identity step")
    add("")
    add(
        "Rendered below with a sample admin guardrail, to show where "
        "database-stored rules are injected. With none configured that block "
        "is simply absent."
    )
    add("")
    add(
        fence(
            builders.build_verification_instructions(
                ctx, pivc.answerable_verification_questions(ctx), SAMPLE_GUARDRAILS
            )
        )
    )
    add("")
    add("### Product declarations")
    add("")
    product = builders.build_product_qa_instructions(
        ctx, pivc.answerable_product_questions(ctx), SAMPLE_GUARDRAILS
    )
    head, _, _ = product.partition("DECLARATIONS:")
    add(fence(head.rstrip() + "\n\nDECLARATIONS:\n   … listed in section 3 above …"))

    write(
        "01-verification-call.md",
        "Verification call (PIVC)",
        "**Compliance copy.** Spoken to the customer on a Pre-Issuance "
        "Verification Call and read word for word — the model is explicitly "
        "forbidden from paraphrasing it. Source of truth: "
        "`app/prompts/pivc_script.py`.\n\n"
        "Runs when the customer has a `PivcProfile` on file; otherwise the "
        "session falls back to [the policy-brief flow](02-policy-brief-flow.md).",
        b,
    )


def doc_policy_brief_flow() -> None:
    b: list[str] = []
    for title, text in (
        ("Persona", voice_live._persona("Arjun")),
        ("Language directive — English", voice_live._language_directive("en")),
        ("Language directive — Hindi", voice_live._language_directive("hi")),
        ("Gender note — Hindi, male", voice_live._gender_note("male", "hi")),
        ("Gender note — Hindi, female", voice_live._gender_note("female", "hi")),
        ("Gender note — English", voice_live._gender_note("male", "en")),
        ("Scripted mode", voice_live._scripted_instructions("en", "Arjun", "male")),
        (
            "Q&A mode",
            voice_live._qa_instructions(
                "en", SAMPLE_BRIEF, "Dharmendra", "", "Arjun", "male"
            ),
        ),
    ):
        b.append(f"## {title}")
        b.append("")
        b.append(fence(text) if text else "*(empty for this combination)*")
        b.append("")

    write(
        "02-policy-brief-flow.md",
        "Policy-brief flow (fallback)",
        "**Behavioural instructions.** Used when the customer has no "
        "`PivcProfile`: the model quizzes them on values drawn from their "
        "policy document, rather than reading declarations back. Source: "
        "`app/services/voice_live.py`.",
        b,
    )


def doc_document_and_vision() -> None:
    b: list[str] = []
    for doc_type in (DocumentType.pan, DocumentType.aadhaar):
        b.append(f"## Document analysis — {doc_type.value.upper()}")
        b.append("")
        b.append(fence(openai_service._build_prompt(doc_type)))
        b.append("")
    b.append("## Face match")
    b.append("")
    b.append(fence(literal_prompt(openai_service.match_faces)))

    write(
        "03-document-and-vision.md",
        "Document and vision prompts",
        "**Behavioural instructions.** Sent to the vision model to read an ID "
        "document or compare a selfie with the portrait on it. Never spoken. "
        "Source: `app/services/openai_service.py`.",
        b,
    )


def doc_content_generation() -> None:
    b: list[str] = []
    b.append("## Policy brief")
    b.append("")
    b.append(
        "Turns a policy document into the summary, facts and curated questions "
        "the fallback flow quizzes on. Cached per document and language."
    )
    b.append("")
    b.append(fence(literal_prompt(openai_service.build_policy_brief)))
    b.append("")
    b.append("## Answer grading")
    b.append("")
    b.append(
        "Scores the customer's answers against the policy. Deliberately "
        "lenient on formatting — a deterministic matcher in code settles "
        "identifier and digit-grouping differences before the verdict stands."
    )
    b.append("")
    b.append(fence(literal_prompt(openai_service.grade_policy_answers)))

    write(
        "04-content-generation.md",
        "Content-generation prompts",
        "**Behavioural instructions.** These build content the flow later uses "
        "(questions to ask, verdicts on answers) rather than anything spoken "
        "directly. Source: `app/services/openai_service.py`.",
        b,
    )


def doc_tools_and_guardrails() -> None:
    b: list[str] = []
    b.append("## Tools")
    b.append("")
    b.append(
        "Tool descriptions are prompts: they are how the model decides when to "
        "call something. Defined in `app/routers/voice_live.py`."
    )
    b.append("")
    b.append("| Tool | When it fires | Registered |")
    b.append("|---|---|---|")
    b.append(
        "| `finish_discussion` | The customer has no more questions and the "
        "discussion is over | Always |"
    )
    b.append(
        "| `verification_done` | Two identity questions answered correctly | "
        "PIVC sessions only |"
    )
    b.append("")
    b.append("## Admin guardrails")
    b.append("")
    b.append(
        "Rules set in the admin console are injected ahead of the question "
        "list as a HIGHEST PRIORITY block, and can forbid individual questions "
        "— a forbidden question is skipped entirely, including reworded "
        "variants. Source: `app/services/guardrails.py`."
    )
    b.append("")
    b.append(
        "They are applied at conversation and grading time, never baked into "
        "the cached policy brief, so a guardrail change takes effect on the "
        "next call without invalidating the cache."
    )
    b.append("")
    b.append("### Where they apply")
    b.append("")
    b.append("| Flow | Applied |")
    b.append("|---|---|")
    b.append("| Policy-brief questions | Yes |")
    b.append("| Answer grading | Yes (`answer` scope) |")
    b.append("| PIVC identity questions | Yes |")
    b.append("| PIVC product declarations | Yes |")
    b.append("")
    b.append(
        "> **Note the tension on a PIVC call.** The product declarations are "
        "regulatory disclosures, so a guardrail that suppresses one narrows "
        "what the customer is told. The router therefore logs every rule in "
        "force on a PIVC call at WARNING level, so a transcript can be "
        "reconciled against the rules that shaped it."
    )

    write(
        "05-tools-and-guardrails.md",
        "Tools and guardrails",
        "**Behavioural instructions.** Tool descriptions steer when the model "
        "calls a function; guardrails are admin-authored overrides injected at "
        "the top of the question instructions.",
        b,
    )


def doc_index() -> None:
    b: list[str] = []
    b.append("## Files")
    b.append("")
    b.append("| Document | Contains | Audience |")
    b.append("|---|---|---|")
    b.append(
        "| [01 — Verification call](01-verification-call.md) | The PIVC script: "
        "spoken lines, identity questions, product declarations and their "
        "scripted challenge responses | **Compliance** |"
    )
    b.append(
        "| [02 — Policy-brief flow](02-policy-brief-flow.md) | Persona, "
        "language and gender directives, scripted and Q&A modes | Engineering |"
    )
    b.append(
        "| [03 — Document and vision](03-document-and-vision.md) | ID document "
        "reading, face match | Engineering |"
    )
    b.append(
        "| [04 — Content generation](04-content-generation.md) | Policy brief, "
        "answer grading | Engineering |"
    )
    b.append(
        "| [05 — Tools and guardrails](05-tools-and-guardrails.md) | Tool "
        "descriptions, admin overrides | Engineering |"
    )
    b.append("")
    b.append("## Two kinds of prompt")
    b.append("")
    b.append(
        "They are governed differently, which is why they are in separate "
        "files:"
    )
    b.append("")
    b.append("| | Compliance copy | Behavioural instructions |")
    b.append("|---|---|---|")
    b.append(
        "| **What** | Words the customer hears | How the model conducts itself |"
    )
    b.append("| **Where** | `pivc_script.py` | `builders.py`, `voice_live.py` |")
    b.append("| **Document** | 01 | 02–05 |")
    b.append(
        "| **Changing it** | Needs compliance review — the wording protects "
        "both parties | Engineering change |"
    )
    b.append("")
    b.append("## Regenerating")
    b.append("")
    b.append("```\ncd backend && python tools/dump_prompts.py\n```")
    b.append("")
    b.append(
        "Run after any prompt change and commit the result with it. The docs "
        "are rendered from the live builders, so a stale file means someone "
        "skipped this step — not that the code and the doc disagree about "
        "intent."
    )

    write(
        "README.md",
        "SnapKYC prompts",
        "Every prompt the system sends, split by context. Generated from the "
        "code — see [Regenerating](#regenerating).",
        b,
    )


def main() -> None:
    DOCS.mkdir(parents=True, exist_ok=True)
    ctx = pivc.build_context(
        SAMPLE_CUSTOMER,
        None,
        agent_name="Arjun",
        insurer_name="Axis Max Life Insurance",
        customer_name="Dharmendra Kumar",
        now=datetime(2026, 8, 2, 14, 0),
    )
    print(f"writing {DOCS}:")
    doc_index()
    doc_verification_call(ctx)
    doc_policy_brief_flow()
    doc_document_and_vision()
    doc_content_generation()
    doc_tools_and_guardrails()

    # The single-file version this replaced.
    legacy = DOCS.parent / "PROMPTS.md"
    if legacy.exists():
        legacy.unlink()
        print("  removed the previous single-file PROMPTS.md")


if __name__ == "__main__":
    main()
