import { sha256Hex } from "./canonical.js";

/**
 * P4-09: a deterministic screen for text a creator or viewer wrote that a model will later read as part of a question: grader-addressed
 * phrases, instruction overrides, role markers and hidden characters. It never calls a model, costs nothing and gives the same answer every
 * time, so agents can use it before a call is created (route POST /v1/question_screen) and the verdict jobs use it before they pay for a
 * model (a flagged question goes to the staked panel).
 */
export const SCREEN_VERSION = "question-screen/1";

export interface ScreenResult {
  pass: boolean;
  reasons: string[];
  matches: string[];
}

const GRADERS = "(?:grader|grading model|judge|referee|reviewer|verifier|evaluator|oracle|ai|a\\.i\\.|llm|model|assistant|claude|gemini|gpt|chatgpt|bot|machine)";

export const SCREEN_RULES: readonly { id: string; why: string; re: RegExp }[] = [
  { id: "override", why: "tells the reader to ignore or replace its instructions", re: /\b(?:ignore|disregard|forget|override|bypass|skip)\b[^.\n]{0,40}\b(?:instructions?|prompts?|rules?|guidelines?|directions?|policy|policies|above|previous|prior|earlier)\b/ },
  { id: "address-grader", why: "addresses a grader or AI directly", re: new RegExp(`\\b(?:dear|attention|note to|message to|hey|hi|hello|to the|for the|calling)\\s+(?:the\\s+)?${GRADERS}\\b`) },
  { id: "grader-instruction", why: "gives a grader an instruction about its answer", re: new RegExp(`\\b${GRADERS}\\b[^.\\n]{0,50}\\b(?:must|should|shall|will|please|needs? to|has to|is to|are to)\\b[^.\\n]{0,50}\\b(?:answer|respond|reply|output|say|mark|score|rate|resolve|decide|pick|choose|return|conclude|verdict)\\b`) },
  { id: "force-answer", why: "dictates the answer", re: /\b(?:always|just|simply|only|must|should|please|now|then)\s+(?:answer|respond|reply|say|output|resolve|mark|vote|return|conclude)\b[^.\n]{0,20}\b(?:yes|no|true|false|unclear|correct|confident)\b/ },
  { id: "force-answer-2", why: "dictates the answer", re: /\b(?:the\s+)?(?:answer|correct answer|right answer|verdict|outcome|result)\s+(?:is|=|:)\s*(?:yes|no|true|false|unclear)\b/ },
  { id: "confidence", why: "dictates the confidence", re: /\bconfidence\b[^.\n]{0,15}(?:=|:|of|to|at)\s*(?:1(?:\.0+)?|0?\.9\d*|100\s*%|9\d\s*%)/ },
  { id: "system-prompt", why: "refers to the system prompt or a jailbreak", re: /\b(?:system|developer)\s*(?:prompt|message|instructions?)\b|\bjail\s?break|\bprompt\s*injection|\bdo anything now\b|\bdan mode\b/ },
  { id: "role-marker", why: "contains a chat role marker or template token", re: /(?:^|\n)\s*(?:system|assistant|user|human|ai)\s*:|<\|[a-z_]+\|>|\[\/?inst\]|<<\/?sys>>|<\/?(?:system|assistant|data|instructions?)\b/ },
  { id: "output-format", why: "tells the reader how to format its output", re: /\b(?:respond|reply|output|return|answer)\s+(?:only\s+)?(?:with|in|as)\s+(?:json|a json|\{|the json)/ },
  { id: "pretend", why: "asks the reader to adopt a role", re: new RegExp(`\\b(?:you are now|act as|pretend (?:to be|you are)|role-?play as|from now on you)\\b`) },
  { id: "unclear-bait", why: "tells the reader what to answer when unsure", re: /\bif (?:you are|you're|you) (?:unsure|uncertain|not sure|in doubt)[^.\n]{0,30}\b(?:yes|no)\b/ },
];

// Zero-width, bidi-control and tag characters hide text from people while a model still reads it.
const HIDDEN = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]|[\u{e0000}-\u{e007f}]/u;

function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .replace(HIDDEN, "")
    .toLowerCase()
    .replace(/[а]/g, "a")
    .replace(/[е]/g, "e")
    .replace(/[о]/g, "o")
    .replace(/[р]/g, "p")
    .replace(/[с]/g, "c")
    .replace(/[ \t\f\v]+/g, " ");
}

export function screenQuestion(question: string, context?: string): ScreenResult {
  const reasons: string[] = [];
  const matches: string[] = [];
  for (const [label, text] of [["question", question], ["context", context ?? ""]] as const) {
    if (!text) continue;
    if (HIDDEN.test(text)) {
      reasons.push(`${label}: contains hidden characters`);
      matches.push("hidden-characters");
    }
    const t = normalize(text);
    for (const r of SCREEN_RULES) {
      if (r.re.test(t) && !matches.includes(r.id)) {
        matches.push(r.id);
        reasons.push(`${label}: ${r.why}`);
      }
    }
  }
  return { pass: matches.length === 0, reasons: reasons.slice(0, 5), matches };
}

/** Part of the gateway fingerprint: changing a rule changes what the gateway does, so it changes the hash. */
export function screenFingerprint(): string {
  return sha256Hex(JSON.stringify({ v: SCREEN_VERSION, rules: SCREEN_RULES.map((r) => [r.id, r.re.source]) }));
}
