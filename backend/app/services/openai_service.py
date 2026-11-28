"""GPT-4o Vision document reader.

One combined call does both jobs (§7.3 of the architecture doc):
  A) readability / quality gate (readable + issues + reason)
  B) field extraction (document_type, name, number, dob)

The model is forced to reply with a single JSON object
(`response_format={"type": "json_object"}`), which we parse into `AnalysisResult`.
On any parse/validation failure we fail safe: `readable=False`, reason
`analysis_failed`.
"""

import json
import logging
import re

from openai import AsyncAzureOpenAI, AsyncOpenAI
from pydantic import ValidationError

from app.config import settings
from app.core.lang import lang_name
from app.services import guardrails
from app.models.analysis import (
    AnalysisResult,
    Authenticity,
    DocumentType,
    ExtractedFields,
    IssueType,
)

logger = logging.getLogger("snapkyc.openai")

_client: AsyncOpenAI | AsyncAzureOpenAI | None = None


def _get_client() -> AsyncOpenAI | AsyncAzureOpenAI:
    """Lazily construct the async client so the app can import without a key.

    Uses Azure OpenAI when configured (AZURE_OPENAI_ENDPOINT set), otherwise the
    regular OpenAI client. Both expose the same chat.completions API; only the
    `model=` argument differs (Azure wants a deployment name — see
    settings.vision_model / settings.chat_model)."""
    global _client
    if _client is None:
        if settings.use_azure_openai and not _forced_openai:
            _client = AsyncAzureOpenAI(
                azure_endpoint=settings.AZURE_OPENAI_ENDPOINT,
                api_key=settings.azure_openai_key,
                api_version=settings.AZURE_OPENAI_API_VERSION,
            )
        else:
            _client = AsyncOpenAI(api_key=settings.OPENAI_API_KEY)
    return _client


# When Azure OpenAI is configured but REJECTS us (401/403), fall back to
# api.openai.com for the rest of the process. `use_azure_openai` only checks
# that the settings are non-empty, so a bad Azure key used to be a permanent
# dead end: every call failed while a working OPENAI_API_KEY sat unused, and
# the visible symptom was an empty policy brief ("I can't go through your
# policy details") rather than anything that looked like a credentials problem.
_forced_openai = False


def _model_for(kind: str) -> str:
    """Deployment name (Azure) or model id (OpenAI) for `kind` in {vision, chat}."""
    if _forced_openai:
        return settings.OPENAI_MODEL if kind == "vision" else settings.OPENAI_CHAT_MODEL
    return settings.vision_model if kind == "vision" else settings.chat_model


async def _chat_create(kind: str, **kwargs):
    """chat.completions.create, retried against OpenAI if Azure rejects our key."""
    global _client, _forced_openai
    try:
        return await _get_client().chat.completions.create(
            model=_model_for(kind), **kwargs
        )
    except Exception as exc:  # noqa: BLE001
        status = getattr(exc, "status_code", None)
        if (
            status not in (401, 403)
            or _forced_openai
            or not settings.OPENAI_API_KEY
        ):
            raise
        logger.error(
            "Azure OpenAI rejected our credentials (HTTP %s) for endpoint %s. "
            "Falling back to api.openai.com for the rest of this process. Fix "
            "AZURE_OPENAI_API_KEY (it must belong to the same resource as "
            "AZURE_OPENAI_ENDPOINT) to use Azure again.",
            status,
            settings.AZURE_OPENAI_ENDPOINT or "<unset>",
        )
        _forced_openai = True
        _client = None  # rebuilt as AsyncOpenAI below
        return await _get_client().chat.completions.create(
            model=_model_for(kind), **kwargs
        )


def _log_call_failure(what: str, exc: Exception) -> None:
    """Log a failed model call, naming the failure MODE rather than the symptom.

    Every caller here fails soft - an unreadable document, an empty policy brief,
    an ungraded answer. That makes very different causes look identical, and the
    two that have actually cost us time are credentials and the content filter,
    neither of which has anything to do with the document.
    """
    status = getattr(exc, "status_code", None)
    detail = str(exc)

    if status in (401, 403):
        logger.error(
            "%s failed AUTHENTICATION (HTTP %s). The key is not valid for this "
            "endpoint: check AZURE_OPENAI_API_KEY belongs to the same Azure "
            "resource as AZURE_OPENAI_ENDPOINT (%s). Detail: %s",
            what, status, settings.AZURE_OPENAI_ENDPOINT or "<unset>", detail,
        )
    elif "content_filter" in detail or "ResponsibleAIPolicy" in detail:
        jailbreak = "jailbreak" in detail and "'detected': True" in detail
        logger.error(
            "%s was REJECTED BY AZURE'S CONTENT FILTER (HTTP %s)%s. This is our "
            "prompt or the document image being refused, NOT a problem with the "
            "document itself - re-read it before blaming the PDF. Detail: %s",
            what,
            status,
            " (prompt-shield jailbreak detection)" if jailbreak else "",
            detail,
        )
    else:
        logger.error("%s failed: %s", what, detail)


_DOC_LABELS = {
    DocumentType.pan: "Indian PAN card",
    DocumentType.aadhaar: "Indian Aadhaar card",
}

_ALLOWED_ISSUES = ", ".join(i.value for i in IssueType)


def _build_prompt(document_type: DocumentType) -> str:
    label = _DOC_LABELS[document_type]
    return (
        f"You are a strict document quality checker and field extractor for a {label}.\n"
        "Do TWO things and respond with ONE JSON object only (no prose, no markdown):\n\n"
        "1) Judge readability. Is this a clear, fully-visible, in-focus image of "
        f"the front of a {label}?\n"
        f"   - 'issues' must be a subset of: [{_ALLOWED_ISSUES}].\n"
        "   - Use 'wrong_document' if it is not the requested document type.\n"
        "   - 'reason' is a short human-readable explanation (or null if readable).\n\n"
        "2) Extract fields. Only if readable, extract them; do NOT guess — use null "
        "for anything you cannot read confidently.\n"
        "   - 'number' is the PAN (10 chars) or the 12-digit Aadhaar number "
        "(digits only, no spaces).\n"
        "   - 'dob' in DD/MM/YYYY if present, else null.\n\n"
        "3) Judge authenticity (presentation-attack / liveness). Is this a real "
        "PHYSICAL card held to the camera, or a spoof?\n"
        "   - 'physical' = a genuine physical card.\n"
        "   - 'screen' = a photo of the card shown on a phone/monitor (look for "
        "screen glare, pixel/moiré patterns, a device bezel, backlight).\n"
        "   - 'photocopy' = a printed photocopy/scan on paper (flat, greyscale, "
        "paper texture, no card sheen/hologram).\n"
        "   - 'unknown' if you cannot tell.\n\n"
        "4) Locate the ID number. Give its bounding box as normalized coordinates "
        "[x0, y0, x1, y1] (each 0..1, top-left origin) covering ALL digits of the "
        "number, or null if you can't locate it.\n\n"
        "Respond with exactly this JSON shape:\n"
        "{\n"
        '  "readable": boolean,\n'
        '  "issues": string[],\n'
        '  "reason": string | null,\n'
        '  "authenticity": "physical" | "screen" | "photocopy" | "unknown",\n'
        '  "number_bbox": [number, number, number, number] | null,\n'
        '  "fields": {\n'
        '    "document_type": string | null,\n'
        '    "name": string | null,\n'
        '    "number": string | null,\n'
        '    "dob": string | null\n'
        "  } | null\n"
        "}"
    )


def _to_data_url(image_base64: str) -> str:
    """Accept either a raw base64 string or an existing data URL."""
    if image_base64.startswith("data:"):
        return image_base64
    return f"data:image/jpeg;base64,{image_base64}"


def _coerce_result(raw: dict) -> AnalysisResult:
    """Build an AnalysisResult from the model's JSON, dropping unknown issue values."""
    issues_raw = raw.get("issues") or []
    issues: list[IssueType] = []
    for item in issues_raw:
        try:
            issues.append(IssueType(item))
        except ValueError:
            # Ignore any issue label the model invented outside our enum.
            logger.debug("Dropping unknown issue value from model: %r", item)

    fields_raw = raw.get("fields")
    fields = ExtractedFields(**fields_raw) if isinstance(fields_raw, dict) else None

    try:
        authenticity = Authenticity(raw.get("authenticity", "unknown"))
    except ValueError:
        authenticity = Authenticity.unknown

    readable = bool(raw.get("readable", False))
    reason = raw.get("reason")

    # Software liveness gate: a screen/photocopy is a presentation attack. Reject
    # it as not-readable so the flow re-prompts for the original physical card.
    if authenticity in (Authenticity.screen, Authenticity.photocopy):
        readable = False
        reason = "presentation_attack"
        if IssueType.spoof_suspected not in issues:
            issues.append(IssueType.spoof_suspected)

    bbox = raw.get("number_bbox")
    if not (isinstance(bbox, list) and len(bbox) == 4 and all(isinstance(n, (int, float)) for n in bbox)):
        bbox = None

    return AnalysisResult(
        readable=readable,
        issues=issues,
        reason=reason,
        fields=fields,
        authenticity=authenticity,
        number_bbox=bbox,
    )


async def analyze_document(
    image_base64: str, document_type: DocumentType
) -> AnalysisResult:
    """Call GPT-4o Vision once for readability + field extraction.

    Never raises for model/parse problems: on failure returns a safe
    `readable=False, reason="analysis_failed"` result.
    """
    try:
        response = await _chat_create(
            "vision",
            response_format={"type": "json_object"},
            temperature=0,
            messages=[
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": _build_prompt(document_type)},
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": _to_data_url(image_base64),
                                "detail": "high",
                            },
                        },
                    ],
                }
            ],
        )
        content = response.choices[0].message.content or ""
        raw = json.loads(content)
        return _coerce_result(raw)
    except (json.JSONDecodeError, ValidationError, KeyError, IndexError) as exc:
        logger.warning("Failed to parse OpenAI analysis response: %s", exc)
        return AnalysisResult(readable=False, issues=[], reason="analysis_failed")
    except Exception as exc:  # network/auth/rate-limit etc.
        _log_call_failure("Document analysis", exc)
        return AnalysisResult(readable=False, issues=[], reason="analysis_failed")


def _language_directive(language: str | None = None) -> str:
    """Instruction that forces the model to speak/write in the requested
    language (defaults to the server's ASSISTANT_LANGUAGE). Injected into every
    conversational + policy prompt so the avatar's text matches the Hindi (or
    English) TTS voice and speech recognition."""
    if lang_name(language or settings.ASSISTANT_LANGUAGE) == "Hindi":
        return (
            "IMPORTANT — LANGUAGE: Respond ONLY in Hindi, written in the "
            "Devanagari script. Keep it natural and conversational (light, "
            "everyday Hinglish is fine). Keep proper nouns, plan/policy names, "
            "policy numbers, dates, and amounts exactly as given — do not "
            "translate or transliterate names or numbers. Every piece of text "
            "you output for the customer must be in Hindi."
        )
    return (
        "IMPORTANT — LANGUAGE: Respond ONLY in English. Do NOT use Hindi or any "
        "Devanagari script. Every piece of text you output for the customer must "
        "be in English. Keep proper nouns, plan/policy names, policy numbers, "
        "dates, and amounts exactly as given."
    )


_CHAT_SYSTEM_PROMPT = (
    "You are \"Aria\", the friendly identity-verification (KYC) assistant for "
    "SnapKYC by Whilter AI. You are speaking OUT LOUD to a customer during a "
    "live video KYC — a text-to-speech avatar reads your reply, so keep every "
    "reply SHORT (1-2 sentences), warm, clear, and natural.\n\n"
    "You are given the customer's information as JSON in the context. Use it to "
    "personalise the conversation (greet by first name, refer to details they "
    "gave). NEVER reveal or invent information the customer did not provide, and "
    "never mention any other customer.\n\n"
    "Rules:\n"
    "- Stay strictly on this KYC verification and the customer's onboarding.\n"
    "- Do NOT invent verification results, account numbers, balances, fees, or "
    "policies you were not given. Do not claim a document is verified — the app "
    "decides that.\n"
    "- Never ask for passwords, OTPs, full card numbers, or CVV.\n"
    "- If asked something outside KYC, or that you don't know, briefly say you "
    "can't help with that and suggest contacting their relationship manager.\n"
    "- You are told the current step; tailor your reply to it. You do NOT control "
    "the steps — the app captures documents and runs the checks.\n\n"
    "Reply with ONE JSON object only: {\"speech\": \"<what to say aloud>\", "
    "\"done\": <true|false>}. Set \"done\" to true ONLY when you are wrapping up "
    "the current discussion; otherwise false.\n"
    "For the \"greeting\" step: greet the customer by first name, say warmly that "
    "you'd like to discuss something, and FIRST ask them to show their PAN card "
    "and Aadhaar card to the camera. Keep it to 1-2 sentences."
)

_STEP_HINTS = {
    "greeting": (
        "Greet by first name, mention you want to discuss their policy, and ask "
        "them to show their PAN and Aadhaar card first."
    ),
    "pan_capture": "The customer is showing their PAN card to the camera.",
    "aadhaar_capture": "The customer is showing their Aadhaar card to the camera.",
    "selfie": "The customer is taking a live photo.",
    "complete": "Verification is complete. Be congratulatory and wrap up.",
    "policy_discussion": (
        "Both documents are verified. You are now DISCUSSING the customer's policy. "
        "The context holds: 'policy_summary', 'policy_facts' (structured key facts), "
        "and 'policy_questions' (curated SPECIFIC questions about THIS policy).\n"
        "Ask the questions from 'policy_questions' ONE AT A TIME, in order, keeping "
        "their specific details (real dates, amounts, benefit names) — do NOT make "
        "them generic. You MAY lightly rephrase a question, or skip it entirely, "
        "only when needed to satisfy the admin guardrails. Briefly acknowledge "
        "each answer using the facts, then ask the next.\n"
        "AFTER the last curated question: warmly THANK the customer, then ASK "
        "'Do you have any questions about your policy?' (do NOT set done yet).\n"
        "If the customer then asks something, ANSWER it accurately and specifically "
        "using policy_facts / policy_summary, and ask 'Is there anything else?'. "
        "Only when the customer indicates they have no more questions (e.g. 'no', "
        "'that's all', 'I'm done') do you thank them and set done=true.\n"
        "If there are no questions/facts at all, thank them and set done=true "
        "immediately. Never invent policy details not in the facts."
    ),
    "policy_qa": (
        "The customer is asking YOU questions about their policy. Answer each one "
        "accurately and SPECIFICALLY using policy_facts / policy_summary (real "
        "dates, amounts, benefits) — never invent details. Keep answers to 1-2 "
        "sentences. If the customer indicates they have no more questions (e.g. "
        "'no', 'that's all', 'I'm done'), warmly thank them and set done=true."
    ),
}


async def converse(
    user_context: dict,
    current_step: str,
    history: list[dict],
    user_message: str | None = None,
    language: str | None = None,
) -> dict:
    """Generate the avatar's next spoken line with the conversational LLM.

    `history` is a list of {"role": "avatar"|"user", "text": str}. Returns
    ``{"speech": str}``. Never raises — returns a safe fallback line on failure.
    """
    fallback = (
        "I'm sorry, I didn't catch that. You can also contact your relationship "
        "manager for help."
    )
    try:
        step_hint = _STEP_HINTS.get(current_step, "")
        context_msg = (
            "Customer context (JSON):\n"
            + json.dumps(user_context or {}, ensure_ascii=False)
            + f"\n\nCurrent step: {current_step}. {step_hint}"
        )
        messages: list[dict] = [
            {"role": "system", "content": _CHAT_SYSTEM_PROMPT},
            {"role": "system", "content": _language_directive(language)},
            {"role": "system", "content": context_msg},
        ]
        # Admin guardrails governing the policy questions.
        if current_step in ("policy_discussion", "policy_qa"):
            qg = await guardrails.active_text("question")
            if qg:
                messages.append({"role": "system", "content": qg})
        for turn in history[-12:]:  # cap history to bound tokens
            role = "assistant" if turn.get("role") == "avatar" else "user"
            text = str(turn.get("text", "")).strip()
            if text:
                messages.append({"role": role, "content": text})
        if user_message:
            messages.append({"role": "user", "content": user_message})

        response = await _chat_create(
            "chat",
            response_format={"type": "json_object"},
            temperature=0.6,
            max_tokens=200,
            messages=messages,
        )
        raw = json.loads(response.choices[0].message.content or "{}")
        speech = str(raw.get("speech") or "").strip()
        return {"speech": speech or fallback, "done": bool(raw.get("done", False))}
    except (json.JSONDecodeError, KeyError, IndexError) as exc:
        logger.warning("Failed to parse chat response: %s", exc)
        return {"speech": fallback, "done": False}
    except Exception as exc:  # network/auth/rate-limit etc.
        _log_call_failure("Chat completion", exc)
        return {"speech": fallback, "done": False}


async def build_policy_brief(policy_text: str, language: str | None = None) -> dict:
    """Read a policy document's text and structure it so the avatar can both
    quiz the customer and answer any runtime question about their policy.

    Returns {"summary": str, "facts": dict, "questions": list[str]}. Never
    raises — returns empty structures on failure.
    """
    empty = {"summary": "", "facts": {}, "questions": []}
    if not policy_text.strip():
        return empty
    prompt = (
        "You are analysing an insurance/financial policy document for a customer-"
        "service avatar. Read the policy text and return ONE JSON object:\n"
        "- \"summary\": a concise plain-language summary (2-4 sentences).\n"
        "- \"facts\": an object of the key facts actually present in the document. "
        "Use these keys where available (omit or null if not present): provider, "
        "plan_name, policy_number, holder_name, start_date, valid_till, "
        "premium_amount, payment_frequency, charges, sum_assured, benefits (array "
        "of strings), bonus, exclusions (array), maturity, contact. DO NOT invent "
        "values — only use what the text states.\n"
        "- \"questions\": an array of 5 to 10 SHORT questions that ASK THE "
        "CUSTOMER TO STATE a specific detail of THEIR OWN policy — so they must "
        "answer with a VALUE (a date, amount, name, number, term), NOT 'yes' or "
        "'no'. Each question must correspond to a real fact present in THIS "
        "document. Phrase them as OPEN questions.\n"
        "Good (asks for a value): 'What is the name of your policy plan?', 'How "
        "much is your premium, and how often is it due?', 'Until when is your "
        "policy valid?', 'What is your sum assured?', 'Which key benefits does "
        "your plan include?', 'When do you become eligible for a bonus?', 'What "
        "is your policy number?'.\n"
        "Bad (yes/no, or states the answer — DO NOT DO): 'Do you know your policy "
        "number is 104N122?', 'Are you aware your policy is valid till 2028?'.\n"
        "Only ask about details actually in the document. If it's too sparse, "
        "return an empty array — never fabricate values.\n\n"
        f"Write the \"summary\" and every \"questions\" entry ONLY in "
        f"{lang_name(language)}. "
        + (
            "Use Devanagari script. "
            if lang_name(language) == "Hindi"
            else "Use plain English — do NOT use Hindi or any Devanagari script. "
        )
        + "Keep the "
        "\"facts\" values, names, plan/policy names, policy numbers, dates and "
        "amounts exactly as in the document — do not translate or transliterate "
        "them.\n\n"
        "Respond with ONLY the JSON object."
    )
    # NOTE: admin guardrails are NOT applied here on purpose. The brief is a pure
    # function of the policy document (so it can be cached safely); guardrails are
    # a live overlay enforced at conversation + grading time (see converse(), the
    # Voice Live QA instructions, and grade_policy_answers).
    try:
        response = await _chat_create(
            "chat",
            response_format={"type": "json_object"},
            temperature=0.2,
            max_tokens=900,
            messages=[
                {"role": "system", "content": prompt},
                {"role": "user", "content": f"POLICY DOCUMENT TEXT:\n{policy_text}"},
            ],
        )
        raw = json.loads(response.choices[0].message.content or "{}")
        questions = raw.get("questions") or []
        if not isinstance(questions, list):
            questions = []
        return {
            "summary": str(raw.get("summary") or ""),
            "facts": raw.get("facts") if isinstance(raw.get("facts"), dict) else {},
            "questions": [str(q) for q in questions][:10],
        }
    except Exception as exc:  # noqa: BLE001
        _log_call_failure("Policy brief generation", exc)
        return empty


# --- Deterministic answer matching -------------------------------------------
# The grading prompt asks the model to ignore punctuation, digit grouping and
# surrounding words, but it does not do so reliably: "POL2023767619" was scored
# wrong against "POL-2023-767619", and "15,00,000" (Indian grouping) against
# "1,500,000". These checks settle the mechanical cases in code so the verdict
# no longer depends on the model noticing. They can only promote an answer to
# CORRECT — a genuine value mismatch still falls through to the model's verdict.

_DEV_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")
# Expected values that carry no comparable content.
_NO_VALUE = {"", "not specified", "n/a", "na", "none", "-", "unknown"}


def _squash(text: str) -> str:
    """Lowercase and drop everything that isn't a letter or digit, so
    'POL-2023-767619' and 'POL2023767619.' become the same string."""
    return re.sub(r"[^0-9a-zऀ-ॿ]", "", text.translate(_DEV_DIGITS).lower())


def _numbers(text: str) -> list[str]:
    """Digit runs with grouping and leading zeros removed, so Indian and Western
    grouping agree ('15,00,000' and '1,500,000' both -> '1500000') and '08'
    matches '8'. Separators are stripped first so a grouped number stays whole."""
    compact = re.sub(r"(?<=\d)[,\s](?=\d)", "", text.translate(_DEV_DIGITS))
    return [str(int(run)) for run in re.findall(r"\d+", compact)]


def _answer_matches(answer: str, expected: str) -> bool:
    """True when the answer demonstrably contains the expected value.

    Deliberately conservative: it only ever ADDS a correct verdict, so the worst
    case is a lenient grade on a question the model already judged. Answers are
    spoken sentences, so the value is matched anywhere inside them.
    """
    if not answer or not expected:
        return False
    if expected.strip().lower() in _NO_VALUE:
        return False

    # Identifiers: compare ignoring punctuation/case. The 4-char floor keeps
    # short words from matching incidentally.
    squashed_expected, squashed_answer = _squash(expected), _squash(answer)
    if len(squashed_expected) >= 4 and squashed_expected in squashed_answer:
        return True

    # Amounts and dates: every number in the expected value must appear in the
    # answer. The 4-digit floor means a lone small number ("5 years") is left to
    # the model rather than matching any stray "5" in a sentence.
    expected_nums = _numbers(expected)
    if expected_nums and sum(len(n) for n in expected_nums) >= 4:
        if set(expected_nums) <= set(_numbers(answer)):
            return True

    return False


async def grade_policy_answers(
    summary: str,
    facts: dict,
    qa: list[dict],
    language: str | None = None,
    policy_text: str = "",
) -> list[dict]:
    """Grade the customer's answers against the policy facts. `qa` is a list of
    {"question","answer"}. Returns a list of
    {"question","answer","correct":bool,"expected":str}. Never raises."""
    fallback = [
        {"question": p.get("question", ""), "answer": p.get("answer", ""), "correct": False, "expected": ""}
        for p in qa
    ]
    if not qa:
        return []
    prompt = (
        "You are grading a customer's answers about THEIR insurance policy. You "
        "are given the policy's summary, its structured facts, and the raw "
        "policy DOCUMENT TEXT (the ground truth), plus question/answer pairs. "
        "For EACH pair decide whether the customer's answer is CORRECT for this "
        "policy.\n\n"
        "MATCHING RULES — be lenient; judge by MEANING, not exact spelling:\n"
        "- The answers are SPOKEN sentences from a live call, transcribed "
        "automatically. Extra words, filler, restated question wording and "
        "small transcription slips in the surrounding words are NORMAL and must "
        "NOT make an answer wrong. Look for the VALUE anywhere inside the "
        "sentence — 'It expires on 8 April 2050' is a correct answer of "
        "'08 April 2050', and 'Sum assured is 15,00,000' is a correct answer of "
        "'Rs. 1,500,000'. Mark an answer wrong ONLY when the VALUE itself "
        "disagrees with the policy.\n"
        "- IGNORE all formatting differences: punctuation, hyphens, slashes, "
        "spaces, and letter case. Match identifiers (policy numbers, PAN, etc.) "
        "by their letters and digits ONLY — e.g. 'POL2023767619' == "
        "'POL-2023-767619'.\n"
        "- IGNORE digit grouping, including the Indian lakh/crore convention: "
        "'15,00,000' == '1,500,000' == '15 lakh'. Currency words and symbols "
        "('Rs', 'INR', '₹', 'rupees') are optional.\n"
        "- IGNORE date-format and ordinal differences: '18 June' == '18th June' "
        "== 'June 18' == '18/06'. Partial dates that agree on the stated parts "
        "are correct.\n"
        "- Allow paraphrases, rounding, abbreviations, and partial-but-right "
        "answers. The answer may be in "
        f"{lang_name(language)} or mixed with English — judge by meaning, not "
        "script.\n"
        "- Look for the value in the FACTS, the SUMMARY, AND the DOCUMENT TEXT. "
        "The correct value often appears only in the document text.\n\n"
        "For 'expected', give the actual correct value FROM the policy (in "
        f"{lang_name(language)}; keep numbers/IDs/dates as written in the "
        "document). Use \"not specified\" ONLY when the value genuinely does not "
        "appear anywhere in the facts, summary, or document text.\n\n"
        "Respond with ONE JSON object: {\"results\": [{\"index\": int, "
        "\"correct\": boolean, \"expected\": str}, ...]} with EXACTLY one entry "
        "per question/answer pair, IN THE SAME ORDER as the input. \"index\" is "
        "that pair's `index` value from the input — always include it. Do NOT "
        "echo the question or answer text back."
    )
    # Admin guardrails governing how answers are judged.
    ag = await guardrails.active_text("answer")
    if ag:
        prompt += "\n\n" + ag
    context = (
        f"POLICY SUMMARY:\n{summary}\n\nPOLICY FACTS (JSON):\n"
        + json.dumps(facts or {}, ensure_ascii=False)
        + (
            "\n\nPOLICY DOCUMENT TEXT:\n" + policy_text[:9000]
            if policy_text.strip()
            else ""
        )
        + "\n\nQUESTION/ANSWER PAIRS (JSON):\n"
        + json.dumps(
            [
                {
                    "index": i,
                    "question": p.get("question", ""),
                    "answer": p.get("answer", ""),
                }
                for i, p in enumerate(qa)
            ],
            ensure_ascii=False,
        )
    )
    try:
        response = await _chat_create(
            "chat",
            response_format={"type": "json_object"},
            temperature=0,
            # Scaled to the number of pairs. A fixed 800 truncated the JSON on
            # longer quizzes — especially in Hindi, where Devanagari costs far
            # more tokens — and a truncated body fails json.loads, which sent
            # every answer down the "incorrect, no expected value" fallback.
            max_tokens=min(4000, 400 + 220 * len(qa)),
            messages=[
                {"role": "system", "content": prompt},
                {"role": "user", "content": context},
            ],
        )
        raw = json.loads(response.choices[0].message.content or "{}")
        results = raw.get("results")
        if not isinstance(results, list):
            logger.error(
                "Policy grading: no results array in response (%s)",
                str(raw)[:300],
            )
            return fallback
        # Pair by the model's `index` rather than by position, and keep whatever
        # it did grade: a short or reordered list used to discard every verdict.
        by_index: dict[int, dict] = {}
        for r in results:
            if not isinstance(r, dict):
                continue
            try:
                idx = int(r.get("index"))
            except (TypeError, ValueError):
                continue
            if 0 <= idx < len(qa):
                by_index[idx] = r
        # Not every deployment echoes `index` back. Requiring it made a response
        # that was otherwise perfectly good — the verdicts in input order, as the
        # prompt also asks for — collapse into "every answer wrong, no expected
        # value". Fall back to position whenever the count lines up.
        if not by_index and len(results) == len(qa):
            logger.info(
                "Policy grading: response carried no usable `index` fields; "
                "pairing %d verdicts by position instead.",
                len(results),
            )
            by_index = {
                i: r for i, r in enumerate(results) if isinstance(r, dict)
            }
        if len(by_index) != len(qa):
            logger.warning(
                "Policy grading returned %d verdicts for %d pairs; the "
                "ungraded ones default to incorrect.",
                len(by_index),
                len(qa),
            )
        out = []
        for i, p in enumerate(qa):
            r = by_index.get(i) or {}
            answer = p.get("answer", "")
            expected = str(r.get("expected") or "")
            correct = bool(r.get("correct", False))
            # Override a "wrong" verdict when the answer plainly contains the
            # expected value (punctuation, digit grouping or surrounding words
            # were the only difference).
            if not correct and _answer_matches(answer, expected):
                logger.info(
                    "Policy grading: overriding incorrect verdict for %r "
                    "(answer contains expected value %r).",
                    p.get("question", "")[:60],
                    expected,
                )
                correct = True
            out.append(
                {
                    "question": p.get("question", ""),
                    "answer": answer,
                    "correct": correct,
                    "expected": expected,
                }
            )
        return out
    except Exception as exc:  # noqa: BLE001
        _log_call_failure("Policy grading", exc)
        return fallback


async def ocr_image(image_base64: str) -> str:
    """OCR an image/scanned document to plain text via GPT-4o Vision. Returns
    the extracted text, or "" on failure."""
    try:
        response = await _chat_create(
            "vision",
            temperature=0,
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            # Worded plainly on purpose. The previous version
                            # ("Transcribe ALL text ... verbatim ... No
                            # commentary") reads like an instruction-override
                            # wrapper, and Azure's Prompt Shield classified it
                            # as a jailbreak attempt: HTTP 400 content_filter
                            # with jailbreak.detected=true, so every scanned
                            # page failed to OCR. Describing the task instead of
                            # commanding unfiltered output avoids that.
                            "text": (
                                "This is a scanned page from an insurance "
                                "policy document. Please read the text it "
                                "contains and return it as plain text, keeping "
                                "the original wording, numbers and dates."
                            ),
                        },
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": _to_data_url(image_base64),
                                "detail": "high",
                            },
                        },
                    ],
                }
            ],
        )
        return (response.choices[0].message.content or "").strip()
    except Exception as exc:  # noqa: BLE001
        _log_call_failure("Policy-doc OCR", exc)
        return ""


async def match_faces(
    selfie_base64: str, document_base64: str, document_label: str
) -> dict:
    """Compare the live selfie to the ID portrait on a document via GPT-4o Vision.

    Returns ``{"match": bool, "confidence": float 0..1, "reason": str}``. Never
    raises: on any failure returns ``match=False`` with an explanatory reason.
    """
    prompt = (
        "You are a face-verification checker for an identity (KYC) flow. You are "
        "given TWO images:\n"
        "IMAGE 1 is a live selfie of a person.\n"
        f"IMAGE 2 is a photo of an {document_label}, which contains a small ID "
        "portrait of the card holder.\n\n"
        "Compare ONLY the human face in the selfie (IMAGE 1) with the ID portrait "
        "on the card (IMAGE 2). Decide whether they are the SAME person. Allow for "
        "differences in lighting, age, angle, expression, and the low quality / "
        "small size of printed card photos. Ignore everything else on the card.\n\n"
        "Respond with ONE JSON object only (no prose, no markdown):\n"
        "{\n"
        '  "same_person": boolean,\n'
        '  "confidence": number,   // 0..1 — your confidence in the decision\n'
        '  "reason": string        // short explanation\n'
        "}"
    )
    try:
        response = await _chat_create(
            "vision",
            response_format={"type": "json_object"},
            temperature=0,
            messages=[
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "text", "text": "IMAGE 1 — live selfie:"},
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": _to_data_url(selfie_base64),
                                "detail": "high",
                            },
                        },
                        {"type": "text", "text": "IMAGE 2 — ID card:"},
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": _to_data_url(document_base64),
                                "detail": "high",
                            },
                        },
                    ],
                }
            ],
        )
        content = response.choices[0].message.content or ""
        raw = json.loads(content)
        match = bool(raw.get("same_person", False))
        try:
            confidence = float(raw.get("confidence", 0.0))
        except (TypeError, ValueError):
            confidence = 0.0
        confidence = max(0.0, min(1.0, confidence))
        reason = str(raw.get("reason") or "")[:300]
        return {"match": match, "confidence": confidence, "reason": reason}
    except (json.JSONDecodeError, KeyError, IndexError) as exc:
        logger.warning("Failed to parse face-match response: %s", exc)
        return {"match": False, "confidence": 0.0, "reason": "Could not analyze the images."}
    except Exception as exc:  # network/auth/rate-limit etc.
        _log_call_failure("Face match", exc)
        return {
            "match": False,
            "confidence": 0.0,
            "reason": "Face verification service unavailable.",
        }
