# Content-generation prompts

> **Generated file — do not edit by hand.** Produced by
> `backend/tools/dump_prompts.py` from the live builders, so it cannot
> describe wording the system does not use.
>
> ```
> cd backend && python tools/dump_prompts.py
> ```


**Behavioural instructions.** These build content the flow later uses (questions to ask, verdicts on answers) rather than anything spoken directly. Source: `app/services/openai_service.py`.

---

## Policy brief

Turns a policy document into the summary, facts and curated questions the fallback flow quizzes on. Cached per document and language.

```text
You are analysing an insurance/financial policy document for a customer-service avatar. Read the policy text and return ONE JSON object:
- "summary": a concise plain-language summary (2-4 sentences).
- "facts": an object of the key facts actually present in the document. Use these keys where available (omit or null if not present): provider, plan_name, policy_number, holder_name, start_date, valid_till, premium_amount, payment_frequency, charges, sum_assured, benefits (array of strings), bonus, exclusions (array), maturity, contact. DO NOT invent values â only use what the text states.
- "questions": an array of 5 to 10 SHORT questions that ASK THE CUSTOMER TO STATE a specific detail of THEIR OWN policy â so they must answer with a VALUE (a date, amount, name, number, term), NOT 'yes' or 'no'. Each question must correspond to a real fact present in THIS document. Phrase them as OPEN questions.
Good (asks for a value): 'What is the name of your policy plan?', 'How much is your premium, and how often is it due?', 'Until when is your policy valid?', 'What is your sum assured?', 'Which key benefits does your plan include?', 'When do you become eligible for a bonus?', 'What is your policy number?'.
Bad (yes/no, or states the answer â DO NOT DO): 'Do you know your policy number is 104N122?', 'Are you aware your policy is valid till 2028?'.
Only ask about details actually in the document. If it's too sparse, return an empty array â never fabricate values.

Write the "summary" and every "questions" entry ONLY in {lang_name(language)}. Use Devanagari script. HindiUse plain English â do NOT use Hindi or any Devanagari script. Keep the "facts" values, names, plan/policy names, policy numbers, dates and amounts exactly as in the document â do not translate or transliterate them.

Respond with ONLY the JSON object.
```

## Answer grading

Scores the customer's answers against the policy. Deliberately lenient on formatting — a deterministic matcher in code settles identifier and digit-grouping differences before the verdict stands.

```text
You are grading a customer's answers about THEIR insurance policy. You are given the policy's summary, its structured facts, and the raw policy DOCUMENT TEXT (the ground truth), plus question/answer pairs. For EACH pair decide whether the customer's answer is CORRECT for this policy.

MATCHING RULES â be lenient; judge by MEANING, not exact spelling:
- The answers are SPOKEN sentences from a live call, transcribed automatically. Extra words, filler, restated question wording and small transcription slips in the surrounding words are NORMAL and must NOT make an answer wrong. Look for the VALUE anywhere inside the sentence â 'It expires on 8 April 2050' is a correct answer of '08 April 2050', and 'Sum assured is 15,00,000' is a correct answer of 'Rs. 1,500,000'. Mark an answer wrong ONLY when the VALUE itself disagrees with the policy.
- IGNORE all formatting differences: punctuation, hyphens, slashes, spaces, and letter case. Match identifiers (policy numbers, PAN, etc.) by their letters and digits ONLY â e.g. 'POL2023767619' == 'POL-2023-767619'.
- IGNORE digit grouping, including the Indian lakh/crore convention: '15,00,000' == '1,500,000' == '15 lakh'. Currency words and symbols ('Rs', 'INR', 'â¹', 'rupees') are optional.
- IGNORE date-format and ordinal differences: '18 June' == '18th June' == 'June 18' == '18/06'. Partial dates that agree on the stated parts are correct.
- Allow paraphrases, rounding, abbreviations, and partial-but-right answers. The answer may be in {lang_name(language)} or mixed with English â judge by meaning, not script.
- Look for the value in the FACTS, the SUMMARY, AND the DOCUMENT TEXT. The correct value often appears only in the document text.

For 'expected', give the actual correct value FROM the policy (in {lang_name(language)}; keep numbers/IDs/dates as written in the document). Use "not specified" ONLY when the value genuinely does not appear anywhere in the facts, summary, or document text.

Respond with ONE JSON object: {"results": [{"index": int, "correct": boolean, "expected": str}, ...]} with EXACTLY one entry per question/answer pair, IN THE SAME ORDER as the input. "index" is that pair's `index` value from the input â always include it. Do NOT echo the question or answer text back.
```
