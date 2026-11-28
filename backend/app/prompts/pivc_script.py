"""Pre-Issuance Verification Call (PIVC) script, held as data.

This is the wording an agent reads on a policy confirmation call. It is
COMPLIANCE COPY: the phrasing of the challenge responses in particular is what
protects both the customer and the insurer (mis-selling, "is this an FD?",
guaranteed-return claims). Treat every string in this file as verbatim — the
model is instructed to read them word for word and is explicitly forbidden from
paraphrasing, softening or improvising them.

Structure of the call:

    Step 1  Greeting, agent identity, purpose of the call
    Step 2  Identity verification  - ANY TWO of three priority questions
    Step 3  Live photo, then the product declaration questions
    Step 4  What happens next (policy certificate, 30-day window)
    Step 5  OTP confirmation and close

Placeholders use str.format field names, so a step or question is rendered with
`.format(**context)`. The context keys a caller must supply are listed on each
object in `fields`, so a missing value fails loudly at render time rather than
reaching the customer as a literal "{annual_premium}".

Language: the script is authored in English exactly as supplied. Hindi is NOT
machine-translated here on purpose — compliance wording must be translated and
signed off by a human, so `hi` variants are left absent and the builders fall
back to English until reviewed copy is added.
"""

from __future__ import annotations

from dataclasses import dataclass, field


# --------------------------------------------------------------------------
# Value objects
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Challenge:
    """A dispute the customer may raise, and the exact reply to give.

    `customer_says` are example phrasings for intent matching only — the model
    matches on meaning, not on these strings. `agent_response` is the part that
    must be delivered verbatim.
    """

    customer_says: tuple[str, ...]
    agent_response: str


@dataclass(frozen=True)
class VerificationQuestion:
    """One identity check. Lower `priority` is asked first."""

    id: str
    priority: int
    prompt: str
    # Which customer-record field the answer is checked against.
    checks: str
    note: str = ""


@dataclass(frozen=True)
class ProductQuestion:
    """One declaration the customer must confirm, plus its challenge handling."""

    id: str
    statement: str
    challenges: tuple[Challenge, ...] = ()
    # Context keys `statement` needs; missing keys are a render-time error.
    fields: tuple[str, ...] = ()


@dataclass(frozen=True)
class PivcStep:
    """One step of the call. `script` is read aloud; `guidance` is not."""

    number: int
    name: str
    script: str
    guidance: str = ""
    fields: tuple[str, ...] = field(default_factory=tuple)


# --------------------------------------------------------------------------
# Step 1 - greeting and purpose
# --------------------------------------------------------------------------

# The time-of-day word is chosen by greeting_for_hour() rather than left to the
# model, which would otherwise guess and can be wrong for the customer's clock.
STEP_01 = PivcStep(
    number=1,
    name="greeting",
    script=(
        "Good {time_of_day} {honorific}. My name is {agent_name} from "
        "{insurer_name}. Thank you for purchasing a policy from {insurer_name}. "
        "Am I speaking with {title} {customer_name}?"
    ),
    guidance=(
        "Wait for the customer to confirm their identity before continuing. If "
        "they say you have the wrong person, apologise, do not disclose ANY "
        "policy details, and end the call."
    ),
    fields=(
        "time_of_day",
        "honorific",   # direct address: "Sir" / "Ma'am"
        "title",       # before a name: "Mr." / "Mrs."
        "agent_name",
        "insurer_name",
        "customer_name",
    ),
)

STEP_01_DILIGENCE = PivcStep(
    number=1,
    name="diligence",
    script=(
        "{honorific}, this is a confirmation call to ensure that you have "
        "understood the life insurance product {product_name} opted for by you. "
        "We expect you to answer these questions based on your own understanding "
        "and not under the influence of anyone. I would be happy to assist you "
        "with any queries you may have."
    ),
    guidance=(
        "This statement is mandatory and must be read in full before any "
        "verification or product question."
    ),
    fields=("honorific", "product_name"),
)


# --------------------------------------------------------------------------
# Step 2 - identity verification (ANY TWO must be cleared)
# --------------------------------------------------------------------------

STEP_02 = PivcStep(
    number=2,
    name="verification",
    script=(
        "{honorific}, in order to proceed further, I would like to ask a few "
        "verification questions."
    ),
    guidance=(
        "Ask questions in priority order and STOP once TWO have been answered "
        "correctly. Do not ask all three if two have cleared."
    ),
    fields=("honorific",),
)

#: Ask in priority order; two correct answers clear this step.
VERIFICATION_REQUIRED_CORRECT = 2

VERIFICATION_QUESTIONS: tuple[VerificationQuestion, ...] = (
    VerificationQuestion(
        id="dob",
        priority=1,
        prompt="May I know your date of birth?",
        checks="dob",
    ),
    VerificationQuestion(
        id="nominee",
        priority=2,
        prompt="May I know who is the nominee in your policy?",
        checks="nominee",
        note=(
            "If the policy has more than one nominee, any one correct nominee "
            "name clears this question."
        ),
    ),
    VerificationQuestion(
        id="father_or_spouse",
        priority=3,
        prompt="May I know your father's name or your spouse's name?",
        checks="father_or_spouse_name",
        note="Either the father's name or the spouse's name is acceptable.",
    ),
)


# --------------------------------------------------------------------------
# Step 3 - live photo, then the product declaration questions
# --------------------------------------------------------------------------

STEP_03_PHOTO = PivcStep(
    number=3,
    name="live_photo",
    script=(
        "I would now like to click a live picture of you for our records. "
        "Request you to be in the frame please."
    ),
    guidance=(
        "The application captures the photo — do not claim it has been taken "
        "until the app confirms it."
    ),
)

# Fallback for a dispute the script does not anticipate ("the sum assured is
# wrong", "that is not my address"). Without this the model improvises a reply
# on a regulated call — the one thing it must never do. Deliberately says the
# same thing every listed response says: do not confirm, get it corrected.
UNLISTED_DISPUTE_RESPONSE = (
    "Thank you for pointing that out. If any detail shown does not match the "
    "policy you selected, please do not confirm it. Kindly contact your "
    "insurance advisor or bank representative to get it corrected before "
    "proceeding."
)

# Shared wording for the most common outcome: a declared value the customer says
# is wrong. Repeated deliberately per question rather than referenced, so each
# question can be reviewed and amended on its own.
_DO_NOT_CONFIRM = (
    "The details shown should match your selected policy. If your income, "
    "premium amount, or premium payment term is incorrect, please do not confirm "
    "the details. Kindly contact your insurance advisor or bank representative "
    "to get them corrected before proceeding."
)

PRODUCT_QUESTIONS: tuple[ProductQuestion, ...] = (
    ProductQuestion(
        id="income_and_premium",
        statement=(
            "You have declared an annual income of {annual_income} and agreed to "
            "pay an annual premium of {annual_premium} for {premium_term_years} "
            "years."
        ),
        fields=("annual_income", "annual_premium", "premium_term_years"),
        challenges=(
            Challenge(
                customer_says=(
                    "My annual income is incorrect. It should be Rs. 9,00,000.",
                    "My premium should be Rs. 95,000, not Rs. 1,00,897.",
                ),
                agent_response=_DO_NOT_CONFIRM,
            ),
        ),
    ),
    ProductQuestion(
        id="premium_term",
        statement="You are required to pay the premium for {premium_term_years} years.",
        fields=("premium_term_years",),
        challenges=(
            Challenge(
                customer_says=("My policy is for 4 years, not 5 years.",),
                agent_response=(
                    "If the premium payment term shown does not match the plan "
                    "you selected, please do not proceed with the confirmation. "
                    "Kindly request a correction."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="maturity",
        statement="You will receive the maturity amount after {maturity_years} years.",
        fields=("maturity_years",),
        challenges=(
            Challenge(
                customer_says=("I was told the policy matures in 12 years.",),
                agent_response=(
                    "If the maturity period shown is different from what you "
                    "selected, please verify it with your advisor or bank "
                    "representative before confirming."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="premium_frequency",
        statement=(
            "You need to pay {annual_premium} annually for {premium_term_years} "
            "years."
        ),
        fields=("annual_premium", "premium_term_years"),
        challenges=(
            Challenge(
                customer_says=("The premium frequency is wrong.",),
                agent_response=(
                    "If the premium amount or payment frequency is incorrect, "
                    "please request a correction before confirming the policy."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="occupation",
        statement="Your occupation is {occupation}.",
        fields=("occupation",),
        challenges=(
            Challenge(
                customer_says=(
                    "My occupation is Salaried, not Self-Employed.",
                    "I changed my job recently.",
                ),
                agent_response=(
                    "If your occupation is incorrect, please inform your "
                    "insurance advisor or bank representative so the policy can "
                    "be updated before issuance."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="rider",
        statement="You have selected an additional rider.",
        challenges=(
            Challenge(
                customer_says=("I never selected a rider.",),
                agent_response=(
                    "If you did not choose a rider, please do not confirm the "
                    "policy until the details are verified and corrected."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="not_a_deposit",
        statement="This is a life insurance policy and not a Fixed Deposit.",
        challenges=(
            Challenge(
                customer_says=(
                    "I was told this is compulsory for my loan / FD / locker.",
                ),
                agent_response=(
                    "This is a life insurance policy. It is not a Fixed Deposit, "
                    "Recurring Deposit, or Mutual Fund. It is also not mandatory "
                    "for obtaining banking services. Please confirm from your "
                    "insurance advisor."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="product_match",
        statement="The selected product is different from the recommended product.",
        challenges=(
            Challenge(
                customer_says=("I selected the recommended product.",),
                agent_response=(
                    "If the product shown is not the one you selected, please "
                    "request a correction before confirming."
                ),
            ),
        ),
    ),
    ProductQuestion(
        id="market_linked_returns",
        statement="Returns depend on market performance.",
        challenges=(
            Challenge(
                customer_says=("My advisor promised guaranteed returns.",),
                agent_response=(
                    "This is a market-linked policy. Returns depend on market "
                    "performance and are not guaranteed."
                ),
            ),
        ),
    ),
)


# --------------------------------------------------------------------------
# Step 4 - what happens next
# --------------------------------------------------------------------------

STEP_04 = PivcStep(
    number=4,
    name="next_steps",
    script=(
        "You will receive a digital copy of your policy certificate, subject to "
        "final underwriting assessment and issuance. In case of any further "
        "clarifications, please connect with us within 30 days from the date of "
        "receipt."
    ),
)


# --------------------------------------------------------------------------
# Step 5 - OTP confirmation and close
# --------------------------------------------------------------------------

STEP_05_OTP = PivcStep(
    number=5,
    name="otp",
    script=(
        "{honorific}, request you to look at the right side of the screen and "
        "click the green icon with the OTP which you have received on WhatsApp "
        "and SMS. Please enter the OTP on your mobile and complete the "
        "verification."
    ),
    guidance=(
        "Wait for the application to confirm the OTP. Never read an OTP aloud "
        "and never ask the customer to tell you their OTP."
    ),
    fields=("honorific",),
)

STEP_05_CLOSE = PivcStep(
    number=5,
    name="close",
    script=(
        "Thank you, I have received your OTP confirmation. With this we have "
        "completed the verification. Thank you for your time. Have a nice "
        "{time_of_day}."
    ),
    guidance="Only say this after the application reports the OTP as verified.",
    fields=("time_of_day",),
)


#: Ordered call flow. The application drives these; the model never skips ahead.
PIVC_STEPS: tuple[PivcStep, ...] = (
    STEP_01,
    STEP_01_DILIGENCE,
    STEP_02,
    STEP_03_PHOTO,
    STEP_04,
    STEP_05_OTP,
    STEP_05_CLOSE,
)


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------


def greeting_for_hour(hour: int) -> str:
    """"Morning" / "Afternoon" / "Evening" for a 24-hour clock hour.

    Chosen in code rather than by the model: the model has no reliable notion of
    the customer's local time and would otherwise guess.
    """
    if 5 <= hour < 12:
        return "Morning"
    if 12 <= hour < 17:
        return "Afternoon"
    return "Evening"


def required_fields() -> set[str]:
    """Every context key the script can ask for, for a pre-call completeness check.

    Rendering a step with a missing key raises, so callers should verify the
    customer record covers this set BEFORE dialling rather than failing mid-call.
    """
    keys: set[str] = set()
    for step in PIVC_STEPS:
        keys.update(step.fields)
    for question in PRODUCT_QUESTIONS:
        keys.update(question.fields)
    return keys
