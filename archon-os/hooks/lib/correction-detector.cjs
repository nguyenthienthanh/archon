'use strict';

/**
 * correction-detector.cjs — is this user prompt a reusable correction, and if
 * so, what lesson does it teach?
 *
 * Deterministic, no model call. The tables are the ones auto-learn.cjs ran on
 * every UserPromptSubmit; they now run once per session, at SessionEnd, over the
 * transcript (hooks/instincts.cjs). Only CORRECTIONS become lessons — auto-learn
 * also logged approvals, which never produced a pattern and are dropped.
 *
 * Pure: no I/O.
 */

const crypto = require('node:crypto');

const CORRECTION_PATTERNS = [
  /^no[,.\s!]/i,
  /^nope/i,
  /^wrong/i,
  /^incorrect/i,
  /^that's not (right|correct|what)/i,
  /^that was wrong/i,
  /^actually[,\s]/i,
  /should (be|have|use|not)/i,
  /shouldn't (be|have|use|do)/i,
  /instead of/i,
  /not like that/i,
  /don't (do|add|use|put|include|create|make|write)/i,
  /do not (do|add|use|put|include|create|make|write)/i,
  /never (add|use|do|include|create|make|write)/i,
  /stop (adding|using|doing|including|creating|making|writing)/i,
  /^(change|fix|update|modify|correct|adjust|remove|delete|undo) (that|this|it)/i,
  /^(change|fix|update|modify|correct) the/i,
  /^that should/i,
  /^it should/i,
  /^please (don't|do not|stop|change|fix|remove)/i,
  /^i (prefer|want|need|like)/i,
  /^always (use|add|include)/i,
  /^(too|very) (verbose|long|short|complex|simple)/i,
  /^(why did you|why are you)/i,
  /^that's (too|unnecessary|overkill|wrong)/i,
  /^(remove|delete|get rid of) (the|all|those|these) (comments?|jsdoc|docstrings?|annotations?)/i,
];

const APPROVAL_PATTERNS = [
  /^(good|great|perfect|excellent|nice|awesome|well done)/i,
  /^that's (good|great|perfect|right|correct|what i wanted)/i,
  /^(yes|yep|yeah)[,.\s!]/i,
  /^exactly/i,
  /^looks good/i,
  /^thank(s| you)/i,
];

const CORRECTION_KEYWORDS = [
  'wrong', 'incorrect', 'mistake', 'error', 'fix', 'change', 'update',
  "don't", 'dont', "shouldn't", 'shouldnt', 'never', 'stop',
  'remove', 'delete', 'undo', 'revert', 'actually', 'instead',
  'too much', 'too many', 'unnecessary', 'overkill', 'verbose',
  'not like', 'not what', 'prefer', 'want you to', 'need you to',
];

// Positive signal: the feedback is about how to work in general.
const GENERAL_FEEDBACK_INDICATORS = [
  /\balways\b/i, /\bnever\b/i, /\bprefer\b/i, /\bstyle\b/i, /\bpattern\b/i,
  /\bconvention\b/i, /\bin general\b/i, /\bby default\b/i,
  /\btoo (verbose|complex|simple|long|short)\b/i, /\bkeep it\b/i,
  /\bdon't add\b.*\b(comments?|jsdoc|docstrings?|emojis?)\b/i,
  /\buse (const|let|var|arrow|async)\b/i, /\bavoid\b/i,
];

// Negative signal: the feedback is about this one task (a file, a value, a name).
const TASK_SPECIFIC_INDICATORS = [
  /\b(src|lib|components?|pages?|utils?|hooks?|services?)\/\w+/i,
  /\.\w{2,4}\b/,
  /\b(change|set|make|use)\b.{0,20}\b(to|=)\s*(["']?\w+["']?|\d+|#[0-9a-f]+)/i,
  /\b(red|blue|green|yellow|black|white|gray|#[0-9a-f]{3,6})\b/i,
  /\b\d{2,}\b/,
  /\b[a-z]+[A-Z][a-zA-Z]*\b/,
  /\b[a-z]+_[a-z]+\b/,
  /\b[A-Z][a-z]+[A-Z][a-zA-Z]*\b/,
  /\b(this|that|the)\s+(button|modal|dialog|form|input|field|page|component|element)\b/i,
  /\b(call|invoke|run|execute)\s+\w+\(/i,
  /\b(line|row|column)\s*\d+/i,
  /\bat\s+(the\s+)?(top|bottom|left|right|start|end)\b/i,
  /\b(rename|move|copy)\s+\w+\s+to\s+\w+/i,
];

const MIN_LEARNABLE_LENGTH = 15;
const MAX_LEARNABLE_LENGTH = 200;

/** Lesson text for rules whose meaning is fixed; others keep the user's words. */
const RULE_LESSONS = {
  no_excessive_comments: 'Keep comments minimal: no excessive comments, JSDoc or docstrings.',
  add_comments: 'Add explanatory comments where the code is not obvious.',
  no_emojis: 'Do not use emojis.',
  be_concise: 'Be concise: avoid verbose output and code.',
  keep_it_simple: 'Keep it short and simple.',
  strict_types: 'Use strict, explicit types.',
  no_any_type: 'Avoid the `any` type.',
  prefer_arrow_functions: 'Prefer arrow functions.',
  prefer_const: 'Prefer const over let/var.',
};

const CATEGORY_TRIGGERS = {
  code_style: 'when writing or editing code',
  code_quality: 'when writing or refactoring code',
  testing: 'when writing or changing tests',
  error_handling: 'when handling errors',
  security: 'when touching auth, secrets or credentials',
  formatting: 'when formatting code',
  react: 'when writing React components',
};
const DEFAULT_TRIGGER = 'when working in this project';

/** @returns {{type: 'correction'|'approval'|null, confidence: number}} */
function analyzeInput(userInput) {
  if (!userInput || userInput.length < 3) return { type: null, confidence: 0 };
  const input = userInput.trim();
  const lower = input.toLowerCase();
  if (CORRECTION_PATTERNS.some((p) => p.test(input))) return { type: 'correction', confidence: 0.9 };
  if (APPROVAL_PATTERNS.some((p) => p.test(input))) return { type: 'approval', confidence: 0.8 };
  const hits = CORRECTION_KEYWORDS.filter((kw) => lower.includes(kw)).length;
  if (hits >= 2) return { type: 'correction', confidence: 0.7 };
  if (hits === 1) return { type: 'correction', confidence: 0.5 };
  return { type: null, confidence: 0 };
}

/** General/reusable feedback vs feedback about the task at hand. */
function isLearnableFeedback(userInput) {
  const input = userInput.trim();
  if (input.length < MIN_LEARNABLE_LENGTH) return false;
  if (input.length > MAX_LEARNABLE_LENGTH) return false;
  const general = GENERAL_FEEDBACK_INDICATORS.some((p) => p.test(input));
  const specific = TASK_SPECIFIC_INDICATORS.filter((p) => p.test(input)).length;
  if (specific >= 2) return false;
  if (specific === 1 && !general) return false;
  return true;
}

const NEGATION = /\b(don't|dont|no|never|remove|stop|avoid|unnecessary|too many)\b/i;

/** @returns {{category: string, rule: string}} */
function categorizeCorrection(userInput) {
  const s = userInput.toLowerCase();
  if (/\b(comments?|jsdocs?|docstrings?|annotations?|documentation)\b/i.test(s)) {
    if (NEGATION.test(s)) return { category: 'code_style', rule: 'no_excessive_comments' };
    if (/\b(add|include|need|want|missing)\b/i.test(s)) return { category: 'code_style', rule: 'add_comments' };
    return { category: 'code_style', rule: 'comments' };
  }
  if (/\b(emoji|emojis)\b/i.test(s)) {
    return { category: 'code_style', rule: NEGATION.test(s) ? 'no_emojis' : 'emojis' };
  }
  if (/\b(verbose|wordy|long|lengthy|too much)\b/i.test(s)) return { category: 'code_style', rule: 'be_concise' };
  if (/\b(brief|short|concise|simple|minimal)\b/i.test(s)) return { category: 'code_style', rule: 'keep_it_simple' };
  if (/\b(types?|typescript|any\b|interfaces?|generics?)\b/i.test(s)) {
    if (/\b(strict|explicit|proper|specific)\b/i.test(s)) return { category: 'code_style', rule: 'strict_types' };
    if (/\b(avoid|no|don't)\b.*\bany\b/i.test(s)) return { category: 'code_style', rule: 'no_any_type' };
    return { category: 'code_style', rule: 'type_safety' };
  }
  if (/\b(arrow|arrow function)\b/i.test(s)) return { category: 'code_style', rule: 'prefer_arrow_functions' };
  if (/\b(const|let|var)\b/i.test(s)) {
    return { category: 'code_style', rule: /\bconst\b/i.test(s) ? 'prefer_const' : 'variable_declaration' };
  }
  if (/\b(async|await|promises?)\b/i.test(s)) return { category: 'code_style', rule: 'async_await' };
  if (/\b(tests?|specs?|coverage|jest|vitest|mocha)\b/i.test(s)) {
    return { category: 'testing', rule: /\b(describe|it|expect|assert)\b/i.test(s) ? 'test_structure' : 'test_quality' };
  }
  if (/\b(imports?|exports?|modules?|require)\b/i.test(s)) {
    return { category: 'code_style', rule: /\borganiz/i.test(s) ? 'organize_imports' : 'imports' };
  }
  if (/\b(naming|names?|variables?|rename)\b/i.test(s)) {
    return { category: 'code_style', rule: /\b(camel|pascal|snake|kebab)\b/i.test(s) ? 'naming_convention' : 'naming' };
  }
  if (/\b(complex|simple|refactor|clean|readable)\b/i.test(s)) return { category: 'code_quality', rule: 'simplicity' };
  if (/\b(error|exception|catch|throw|try)\b/i.test(s)) return { category: 'error_handling', rule: 'error_handling' };
  if (/\b(security|auth|password|token|secret|credential)\b/i.test(s)) return { category: 'security', rule: 'security_practice' };
  if (/\b(format|indent|spacing|whitespace|prettier|eslint)\b/i.test(s)) return { category: 'formatting', rule: 'code_formatting' };
  if (/\b(hook|usestate|useeffect|usememo|usecallback)\b/i.test(s)) return { category: 'react', rule: 'hooks_usage' };
  if (/\b(component|prop|props|state)\b/i.test(s)) return { category: 'react', rule: 'component_design' };
  return { category: 'general', rule: 'preference' };
}

/** Instinct ids are file names: lowercase, digits and hyphens only. */
function slugId(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

function shortHash(text) {
  const norm = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 8);
}

/**
 * Candidate instinct for a (category, rule) pair. `words` is what the user said;
 * it becomes the lesson when the rule has no fixed wording, and the identity of
 * an uncategorised preference (two different preferences must not share an id).
 */
function candidateFor(category, rule, words) {
  const text = String(words || '').replace(/\s+/g, ' ').trim();
  const generic = category === 'general' && rule === 'preference';
  if (generic && !text) return null;
  return {
    id: generic ? `pref-${shortHash(text)}` : slugId(`${category}-${rule}`),
    domain: category,
    trigger: CATEGORY_TRIGGERS[category] || DEFAULT_TRIGGER,
    lesson: RULE_LESSONS[rule] || text || rule.replace(/_/g, ' '),
  };
}

/**
 * The lesson a prompt teaches, or null when it teaches nothing reusable.
 * @returns {{id: string, domain: string, trigger: string, lesson: string}|null}
 */
function analyzePrompt(prompt) {
  const text = String(prompt || '').trim();
  if (text.length < 5 || text.startsWith('/')) return null;
  const a = analyzeInput(text);
  if (a.type !== 'correction' || a.confidence < 0.5) return null;
  if (!isLearnableFeedback(text)) return null;
  const { category, rule } = categorizeCorrection(text);
  return candidateFor(category, rule, text);
}

module.exports = {
  analyzePrompt,
  analyzeInput,
  isLearnableFeedback,
  categorizeCorrection,
  candidateFor,
  slugId,
  shortHash,
  RULE_LESSONS,
};
