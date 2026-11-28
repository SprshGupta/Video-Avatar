# SnapKYC prompts

> **Generated file — do not edit by hand.** Produced by
> `backend/tools/dump_prompts.py` from the live builders, so it cannot
> describe wording the system does not use.
>
> ```
> cd backend && python tools/dump_prompts.py
> ```


Every prompt the system sends, split by context. Generated from the code — see [Regenerating](#regenerating).

---

## Files

| Document | Contains | Audience |
|---|---|---|
| [01 — Verification call](01-verification-call.md) | The PIVC script: spoken lines, identity questions, product declarations and their scripted challenge responses | **Compliance** |
| [02 — Policy-brief flow](02-policy-brief-flow.md) | Persona, language and gender directives, scripted and Q&A modes | Engineering |
| [03 — Document and vision](03-document-and-vision.md) | ID document reading, face match | Engineering |
| [04 — Content generation](04-content-generation.md) | Policy brief, answer grading | Engineering |
| [05 — Tools and guardrails](05-tools-and-guardrails.md) | Tool descriptions, admin overrides | Engineering |

## Two kinds of prompt

They are governed differently, which is why they are in separate files:

| | Compliance copy | Behavioural instructions |
|---|---|---|
| **What** | Words the customer hears | How the model conducts itself |
| **Where** | `pivc_script.py` | `builders.py`, `voice_live.py` |
| **Document** | 01 | 02–05 |
| **Changing it** | Needs compliance review — the wording protects both parties | Engineering change |

## Regenerating

```
cd backend && python tools/dump_prompts.py
```

Run after any prompt change and commit the result with it. The docs are rendered from the live builders, so a stale file means someone skipped this step — not that the code and the doc disagree about intent.
