# Document and vision prompts

> **Generated file — do not edit by hand.** Produced by
> `backend/tools/dump_prompts.py` from the live builders, so it cannot
> describe wording the system does not use.
>
> ```
> cd backend && python tools/dump_prompts.py
> ```


**Behavioural instructions.** Sent to the vision model to read an ID document or compare a selfie with the portrait on it. Never spoken. Source: `app/services/openai_service.py`.

---

## Document analysis — PAN

```text
You are a strict document quality checker and field extractor for a Indian PAN card.
Do TWO things and respond with ONE JSON object only (no prose, no markdown):

1) Judge readability. Is this a clear, fully-visible, in-focus image of the front of a Indian PAN card?
   - 'issues' must be a subset of: [blurry, glare, partial, too_far, wrong_document, spoof_suspected].
   - Use 'wrong_document' if it is not the requested document type.
   - 'reason' is a short human-readable explanation (or null if readable).

2) Extract fields. Only if readable, extract them; do NOT guess — use null for anything you cannot read confidently.
   - 'number' is the PAN (10 chars) or the 12-digit Aadhaar number (digits only, no spaces).
   - 'dob' in DD/MM/YYYY if present, else null.

3) Judge authenticity (presentation-attack / liveness). Is this a real PHYSICAL card held to the camera, or a spoof?
   - 'physical' = a genuine physical card.
   - 'screen' = a photo of the card shown on a phone/monitor (look for screen glare, pixel/moiré patterns, a device bezel, backlight).
   - 'photocopy' = a printed photocopy/scan on paper (flat, greyscale, paper texture, no card sheen/hologram).
   - 'unknown' if you cannot tell.

4) Locate the ID number. Give its bounding box as normalized coordinates [x0, y0, x1, y1] (each 0..1, top-left origin) covering ALL digits of the number, or null if you can't locate it.

Respond with exactly this JSON shape:
{
  "readable": boolean,
  "issues": string[],
  "reason": string | null,
  "authenticity": "physical" | "screen" | "photocopy" | "unknown",
  "number_bbox": [number, number, number, number] | null,
  "fields": {
    "document_type": string | null,
    "name": string | null,
    "number": string | null,
    "dob": string | null
  } | null
}
```

## Document analysis — AADHAAR

```text
You are a strict document quality checker and field extractor for a Indian Aadhaar card.
Do TWO things and respond with ONE JSON object only (no prose, no markdown):

1) Judge readability. Is this a clear, fully-visible, in-focus image of the front of a Indian Aadhaar card?
   - 'issues' must be a subset of: [blurry, glare, partial, too_far, wrong_document, spoof_suspected].
   - Use 'wrong_document' if it is not the requested document type.
   - 'reason' is a short human-readable explanation (or null if readable).

2) Extract fields. Only if readable, extract them; do NOT guess — use null for anything you cannot read confidently.
   - 'number' is the PAN (10 chars) or the 12-digit Aadhaar number (digits only, no spaces).
   - 'dob' in DD/MM/YYYY if present, else null.

3) Judge authenticity (presentation-attack / liveness). Is this a real PHYSICAL card held to the camera, or a spoof?
   - 'physical' = a genuine physical card.
   - 'screen' = a photo of the card shown on a phone/monitor (look for screen glare, pixel/moiré patterns, a device bezel, backlight).
   - 'photocopy' = a printed photocopy/scan on paper (flat, greyscale, paper texture, no card sheen/hologram).
   - 'unknown' if you cannot tell.

4) Locate the ID number. Give its bounding box as normalized coordinates [x0, y0, x1, y1] (each 0..1, top-left origin) covering ALL digits of the number, or null if you can't locate it.

Respond with exactly this JSON shape:
{
  "readable": boolean,
  "issues": string[],
  "reason": string | null,
  "authenticity": "physical" | "screen" | "photocopy" | "unknown",
  "number_bbox": [number, number, number, number] | null,
  "fields": {
    "document_type": string | null,
    "name": string | null,
    "number": string | null,
    "dob": string | null
  } | null
}
```

## Face match

```text
You are a face-verification checker for an identity (KYC) flow. You are given TWO images:
IMAGE 1 is a live selfie of a person.
IMAGE 2 is a photo of an {document_label}, which contains a small ID portrait of the card holder.

Compare ONLY the human face in the selfie (IMAGE 1) with the ID portrait on the card (IMAGE 2). Decide whether they are the SAME person. Allow for differences in lighting, age, angle, expression, and the low quality / small size of printed card photos. Ignore everything else on the card.

Respond with ONE JSON object only (no prose, no markdown):
{
same_personconfidencereason}
```
