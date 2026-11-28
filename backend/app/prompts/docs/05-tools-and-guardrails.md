# Tools and guardrails

> **Generated file — do not edit by hand.** Produced by
> `backend/tools/dump_prompts.py` from the live builders, so it cannot
> describe wording the system does not use.
>
> ```
> cd backend && python tools/dump_prompts.py
> ```


**Behavioural instructions.** Tool descriptions steer when the model calls a function; guardrails are admin-authored overrides injected at the top of the question instructions.

---

## Tools

Tool descriptions are prompts: they are how the model decides when to call something. Defined in `app/routers/voice_live.py`.

| Tool | When it fires | Registered |
|---|---|---|
| `finish_discussion` | The customer has no more questions and the discussion is over | Always |
| `verification_done` | Two identity questions answered correctly | PIVC sessions only |

## Admin guardrails

Rules set in the admin console are injected ahead of the question list as a HIGHEST PRIORITY block, and can forbid individual questions — a forbidden question is skipped entirely, including reworded variants. Source: `app/services/guardrails.py`.

They are applied at conversation and grading time, never baked into the cached policy brief, so a guardrail change takes effect on the next call without invalidating the cache.

### Where they apply

| Flow | Applied |
|---|---|
| Policy-brief questions | Yes |
| Answer grading | Yes (`answer` scope) |
| PIVC identity questions | Yes |
| PIVC product declarations | Yes |

> **Note the tension on a PIVC call.** The product declarations are regulatory disclosures, so a guardrail that suppresses one narrows what the customer is told. The router therefore logs every rule in force on a PIVC call at WARNING level, so a transcript can be reconciled against the rules that shaped it.
