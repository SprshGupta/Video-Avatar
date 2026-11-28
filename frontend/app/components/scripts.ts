// -----------------------------------------------------------------------------
// Avatar scripts — every line the LITE-mode avatar speaks, in one place so the
// wording can be reworded without touching flow logic. Re-prompts are chosen
// from the `issues` the analysis returns.
//
// Multilingual: an English (`scriptsEn`) and a Hindi (`scriptsHi`) set share the
// same shape; the exported `scripts` is selected by ASSISTANT_LANG so every call
// site (scripts.greeting(name), scripts.requestPan, …) stays unchanged. The
// spoken language must match the TTS voice (backend TTS_LANGUAGE) and the speech
// recognition locale (RECOGNITION_LANG).
// -----------------------------------------------------------------------------

import { ASSISTANT_LANG, type IssueType } from "./constants";

/** The guided flow's client-side states. */
export type FlowState =
  | "name_entry"
  | "welcome"
  | "pan_capture"
  | "aadhaar_capture"
  | "review"
  | "selfie"
  | "challenge"
  // PIVC step 5: waiting for the customer to enter the one-time code. The call
  // is not complete until it is accepted.
  | "otp"
  | "complete";

/** Shape shared by every language's script set. */
export interface Scripts {
  greeting: (name: string, avatarName: string) => string;
  greetingFull: (name: string, policyName: string, avatarName: string) => string;
  /** Local-dev short greeting (LOCAL_MODE): just "Hi {name}", then straight to
   *  verification. */
  greetingLocal: (name: string) => string;
  policyIntro: string;
  selfiePrompt: string;
  selfieIntro: string;
  resume: (name: string, docLabel: string) => string;
  requestPan: string;
  panCaptured: string;
  aadhaarCaptured: string;
  review: string;
  retry: (docLabel: string) => string;
  complete: (name: string) => string;
  /** Spoken when the session ends WITHOUT the policy Q&A having run (e.g. the
   *  policy document could not be read). Must not claim the KYC passed. */
  completeIncomplete: (name: string) => string;
  /** Spoken once the policy questions are done, to introduce the photo step.
   *  Distinct from `selfiePrompt`, which the older capture flow uses mid-flow. */
  selfieAfterQuestions: (name: string) => string;
  /** Spoken when a second face appears - the flow pauses until it is gone. */
  extraFacePause: string;
  /** Spoken when the frame is clear again and the flow resumes. */
  extraFaceResume: string;
  /** Spoken when a document isn't provided after the auto-capture cap. */
  skipPan: string;
  skipContinue: string;
  /** Default on-screen caption at the selfie step (display only). */
  lookStraight: string;
  reprompt: (docLabel: string, issues: IssueType[], reason?: string | null) => string;
}

const scriptsEn: Scripts = {
  greeting: (name, avatarName) =>
    (avatarName
      ? `Hello ${name}, I'm ${avatarName}, your virtual assistant. `
      : `Hi ${name}, `) +
    `I'd like to go over a few details about your policy with you.`,

  greetingLocal: (name) => `Hi ${name}!`,

  greetingFull: (name, policyName, avatarName) =>
    (avatarName
      ? `Hello ${name}, I'm ${avatarName}, your virtual assistant. You're welcome to Axis Max Life Insurance. `
      : `Hello ${name}, welcome to Axis Max Life Insurance. `) +
    `Congratulations on purchasing your ${policyName} policy. I'd like to take a few ` +
    `minutes to walk you through some important details about your policy and make sure ` +
    `you understand its key features and benefits. Let's begin with a few quick questions.`,

  policyIntro:
    "Let's go through a few quick questions about your policy.",

  selfiePrompt: "Thank you! Now please look straight at the camera for your photo.",

  selfieIntro:
    "Great, that's your Aadhaar done — now let's take your photo, so please follow my instructions.",

  resume: (name, docLabel) =>
    `Welcome back, ${name}. Let's pick up where you left off — please show your ${docLabel}.`,

  requestPan: "Please show your PAN card inside the box.",

  panCaptured: "Got your PAN. Now please show your Aadhaar card.",

  aadhaarCaptured:
    "Great, that's your Aadhaar done. Finally, please look straight at the camera so I can take your photo.",

  review:
    "Please review your details. If anything looks wrong, tap Retry on that card to recapture it — otherwise, let's take your photo.",

  retry: (docLabel) => `Let's try your ${docLabel} again.`,

  complete: (name) =>
    `Thank you, ${name}. Your verification is complete — have a great day!`,

  selfieAfterQuestions: (name) =>
    `Thank you, ${name}. That's all the questions. Finally, I need to take a ` +
    `quick photo of you for our records. Please look straight at the camera.`,

  extraFacePause:
    "I can see more than one person in the frame. For your privacy and " +
    "security this verification must be completed by you alone, so I'll pause " +
    "here. Could I ask anyone else to step out of view, please?",

  extraFaceResume: "Thank you. Let's continue.",

  completeIncomplete: (name) =>
    `Thank you, ${name}. I couldn't go through your policy questions this time, ` +
    `so your verification isn't finished — our team will review it and get back ` +
    `to you.`,

  skipPan: "No problem — let's move on to your Aadhaar card.",
  skipContinue: "That's alright — let's continue.",
  lookStraight: "Please look straight at the camera",

  reprompt: (docLabel, issues, reason) => {
    if (issues.includes("spoof_suspected") || reason === "presentation_attack") {
      return "Please show the real card, not a photo or screen.";
    }
    switch (issues[0]) {
      case "glare":
        return "There's glare — tilt the card a little.";
      case "blurry":
        return "It's blurry — hold the card steady.";
      case "too_far":
        return "Move the card a bit closer.";
      case "partial":
        return "Fit the whole card inside the box.";
      case "wrong_document":
        return `That doesn't look like a ${docLabel}.`;
      default:
        if (reason === "invalid_pan_format") return "I can't read the PAN number — hold it steady.";
        if (reason === "invalid_aadhaar_checksum")
          return "I can't read the Aadhaar number — hold it steady.";
        return "Fix the position so I can read it.";
    }
  },
};

// Localise the English doc labels ("PAN card" / "Aadhaar card") that the flow
// passes in, so Hindi lines read naturally.
const docHi = (label: string): string =>
  label.replace(/PAN card/i, "पैन कार्ड").replace(/Aadhaar card/i, "आधार कार्ड");

// Hindi has gendered first-person verbs, so the avatar's self-referring lines
// depend on its gender ("मैं करता हूँ" for male vs "करती" for female). Build the
// Hindi set for a given gender; only the self-referring lines differ.
function buildHi(gender: "male" | "female"): Scripts {
  const male = gender === "male";
  const asst = male ? "आपका वर्चुअल असिस्टेंट" : "आपकी वर्चुअल असिस्टेंट";
  const chahta = male ? "चाहता" : "चाहती"; // (करना) चाहता/चाहती हूँ
  const poochunga = male ? "पूछूँगा" : "पूछूँगी"; // I will ask
  const padhPaRaha = male ? "पढ़ पा रहा" : "पढ़ पा रही"; // I can('t) read

  return {
    greeting: (name, avatarName) =>
      (avatarName
        ? `नमस्ते ${name}, मैं ${avatarName} हूँ, ${asst}। `
        : `नमस्ते ${name}, `) +
      `मैं आपकी पॉलिसी से जुड़ी कुछ बातें आपके साथ चर्चा करना ${chahta} हूँ।`,

    greetingLocal: (name) => `नमस्ते ${name}!`,

    greetingFull: (name, policyName, avatarName) =>
      (avatarName
        ? `नमस्ते ${name}, मैं ${avatarName} हूँ, ${asst}। एक्सिस मैक्स लाइफ इंश्योरेंस में आपका स्वागत है। `
        : `नमस्ते ${name}, एक्सिस मैक्स लाइफ इंश्योरेंस में आपका स्वागत है। `) +
      `आपकी ${policyName} पॉलिसी लेने पर बधाई हो। मैं कुछ मिनट लेकर आपकी पॉलिसी की कुछ ज़रूरी बातें ` +
      `समझाना ${chahta} हूँ ताकि आप इसकी मुख्य विशेषताओं और लाभों को अच्छी तरह समझ सकें। चलिए कुछ आसान सवालों से शुरू करते हैं।`,

    policyIntro:
      "चलिए आपकी पॉलिसी से जुड़े कुछ आसान सवालों से शुरू करते हैं।",

    selfiePrompt: "धन्यवाद! अब कृपया अपनी फ़ोटो के लिए सीधे कैमरे की ओर देखें।",

    selfieIntro:
      "बढ़िया, आपका आधार हो गया — अब चलिए आपकी फ़ोटो लेते हैं, तो कृपया मेरे निर्देशों का पालन करें।",

    resume: (name, docLabel) =>
      `वापसी पर स्वागत है, ${name}। चलिए वहीं से आगे बढ़ते हैं जहाँ आपने छोड़ा था — कृपया अपना ${docHi(docLabel)} दिखाएँ।`,

    requestPan: "कृपया अपना पैन कार्ड बॉक्स के अंदर दिखाएँ।",

    panCaptured: "आपका पैन मिल गया। अब कृपया अपना आधार कार्ड दिखाएँ।",

    aadhaarCaptured:
      "बढ़िया, आपका आधार हो गया। आख़िर में, कृपया सीधे कैमरे की ओर देखें ताकि मैं आपकी फ़ोटो ले सकूँ।",

    review:
      "कृपया अपने विवरण जाँच लें। अगर कुछ ग़लत लगे, तो उस कार्ड पर Retry दबाकर उसे दोबारा कैप्चर करें — वरना, चलिए आपकी फ़ोटो लेते हैं।",

    retry: (docLabel) => `चलिए आपका ${docHi(docLabel)} दोबारा कोशिश करते हैं।`,

    complete: (name) =>
      `धन्यवाद, ${name}। आपका सत्यापन पूरा हो गया — आपका दिन शुभ हो!`,

    selfieAfterQuestions: (name) =>
      `धन्यवाद, ${name}। सवाल पूरे हो गए। अंत में, हमारे रिकॉर्ड के लिए मुझे ` +
      `आपकी एक फ़ोटो लेनी है। कृपया सीधे कैमरे की ओर देखें।`,

    extraFacePause:
      "मुझे फ़्रेम में एक से अधिक व्यक्ति दिखाई दे रहे हैं। आपकी निजता और " +
      "सुरक्षा के लिए यह सत्यापन केवल आपको ही पूरा करना है, इसलिए मैं यहाँ " +
      "रुक रहा हूँ। कृपया किसी और को फ़्रेम से बाहर जाने के लिए कहें।",

    extraFaceResume: "धन्यवाद। चलिए आगे बढ़ते हैं।",

    completeIncomplete: (name) =>
      `धन्यवाद, ${name}। मैं इस बार आपकी पॉलिसी के सवाल नहीं कर पाया, ` +
      `इसलिए आपका सत्यापन पूरा नहीं हुआ — हमारी टीम इसकी समीक्षा करके आपसे संपर्क करेगी।`,

    skipPan: "कोई बात नहीं — चलिए आपके आधार कार्ड की ओर बढ़ते हैं।",
    skipContinue: "ठीक है — चलिए आगे बढ़ते हैं।",
    lookStraight: "कृपया सीधे कैमरे की ओर देखें",

    reprompt: (docLabel, issues, reason) => {
      if (issues.includes("spoof_suspected") || reason === "presentation_attack") {
        return "कृपया असली कार्ड दिखाएँ, फ़ोटो या स्क्रीन नहीं।";
      }
      switch (issues[0]) {
        case "glare":
          return "चमक आ रही है — कार्ड को थोड़ा झुकाएँ।";
        case "blurry":
          return "धुंधला है — कार्ड को स्थिर रखें।";
        case "too_far":
          return "कार्ड को थोड़ा पास लाएँ।";
        case "partial":
          return "पूरा कार्ड बॉक्स के अंदर रखें।";
        case "wrong_document":
          return `यह ${docHi(docLabel)} जैसा नहीं लग रहा।`;
        default:
          if (reason === "invalid_pan_format")
            return `मैं पैन नंबर नहीं ${padhPaRaha} — कार्ड को स्थिर रखें।`;
          if (reason === "invalid_aadhaar_checksum")
            return `मैं आधार नंबर नहीं ${padhPaRaha} — कार्ड को स्थिर रखें।`;
          return "पढ़ने के लिए कार्ड की स्थिति ठीक करें।";
      }
    },
  };
}

/** Script set for a given language + avatar gender (gender only affects Hindi
 *  verb forms; English is genderless). */
export function getScripts(lang: "hi" | "en", gender: "male" | "female" = "female"): Scripts {
  return lang === "hi" ? buildHi(gender) : scriptsEn;
}

/** Default set (from the build-time constant); runtime code should prefer
 *  getScripts(selectedLang) so the on-screen choice takes effect. */
export const scripts: Scripts = getScripts(ASSISTANT_LANG);

// -----------------------------------------------------------------------------
// Liveness: a random, casual personal question the user answers aloud. This is
// a human-presence check (are you really here, right now), not a correctness
// test — any genuine spoken answer passes.
// -----------------------------------------------------------------------------

const PERSONAL_QUESTIONS_EN = [
  "what did you eat this morning?",
  "what city are you in right now?",
  "what is your favourite colour?",
  "what did you do yesterday?",
  "what is the weather like where you are today?",
  "what is your favourite food?",
] as const;

const PERSONAL_QUESTIONS_HI = [
  "आपने आज सुबह क्या खाया?",
  "आप अभी किस शहर में हैं?",
  "आपका पसंदीदा रंग कौन सा है?",
  "आपने कल क्या किया?",
  "आज आपके यहाँ मौसम कैसा है?",
  "आपका पसंदीदा खाना क्या है?",
] as const;

export const PERSONAL_QUESTIONS: readonly string[] =
  ASSISTANT_LANG === "hi" ? PERSONAL_QUESTIONS_HI : PERSONAL_QUESTIONS_EN;

/** Pick a random personal question for the liveness check. */
export function buildLivenessQuestion(): string {
  const i = Math.floor(Math.random() * PERSONAL_QUESTIONS.length);
  return PERSONAL_QUESTIONS[i];
}

const livenessScriptsEn = {
  ask: (question: string): string =>
    `Almost done — just one quick question so I know you're really here. ${question}`,
} as const;

const livenessScriptsHi = {
  ask: (question: string): string =>
    `बस एक आख़िरी छोटा सवाल ताकि मुझे पता चले कि आप सच में यहाँ हैं। ${question}`,
} as const;

export const livenessScripts =
  ASSISTANT_LANG === "hi" ? livenessScriptsHi : livenessScriptsEn;
