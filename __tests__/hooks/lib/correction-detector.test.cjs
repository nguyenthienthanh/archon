/**
 * Tests for archon-os/hooks/lib/correction-detector.cjs — the correction
 * tables that auto-learn.cjs ran per prompt, now run once per session by
 * hooks/instincts.cjs. Pure-function tests.
 */

const {
  analyzeInput,
  categorizeCorrection,
  isLearnableFeedback,
  shortHash,
} = require('../../../archon-os/hooks/lib/correction-detector.cjs');

describe('correction-detector', () => {
  describe('shortHash', () => {
    it('is deterministic', () => {
      expect(shortHash('always prefer tabs')).toBe(shortHash('always prefer tabs'));
    });
    it('is 8 hex chars', () => {
      expect(shortHash('anything')).toMatch(/^[0-9a-f]{8}$/);
    });
    it('normalizes case and whitespace to the same hash', () => {
      expect(shortHash('Hello   World')).toBe(shortHash('hello world'));
    });
    it('trims surrounding whitespace', () => {
      expect(shortHash('  hello world  ')).toBe(shortHash('hello world'));
    });
    it('different content gives a different hash', () => {
      expect(shortHash('alpha')).not.toBe(shortHash('beta'));
    });
  });

  describe('isLearnableFeedback', () => {
    it('rejects input under the minimum length', () => {
      expect(isLearnableFeedback('no')).toBe(false);
    });

    it('rejects input over the maximum length', () => {
      expect(isLearnableFeedback('always '.repeat(40))).toBe(false); // 280 chars
    });

    it('accepts general style feedback', () => {
      expect(isLearnableFeedback('always prefer tabs over spaces')).toBe(true);
    });

    it('rejects feedback with two or more task-specific signals', () => {
      expect(isLearnableFeedback('change the color to #fff in src/components/Button.tsx')).toBe(false);
    });

    it('rejects a single task-specific signal with no general signal', () => {
      expect(isLearnableFeedback('rename foo to bar please')).toBe(false);
    });

    it('accepts long-enough feedback with no signals either way', () => {
      expect(isLearnableFeedback('please respond faster')).toBe(true);
    });

    it('length check precedes indicator checks', () => {
      expect(isLearnableFeedback('always')).toBe(false);
    });
  });

  describe('categorizeCorrection', () => {
    it('maps negative comment feedback to no_excessive_comments', () => {
      expect(categorizeCorrection("don't add a comment here")).toEqual({ category: 'code_style', rule: 'no_excessive_comments' });
    });
    it('maps positive comment feedback to add_comments', () => {
      expect(categorizeCorrection('please add a comment to this')).toEqual({ category: 'code_style', rule: 'add_comments' });
    });

    // Regression guards: the keyword lists were \b-anchored singulars, so the
    // single most common phrasing of a style correction ("stop adding so many
    // comments") missed the code_style branch and fell back to 'general'.
    it('matches plural "comments"', () => {
      expect(categorizeCorrection("don't add so many comments").rule).toBe('no_excessive_comments');
    });
    it('matches plural "types"', () => {
      expect(categorizeCorrection('use explicit types here').category).toBe('code_style');
    });
    it('matches plural "tests"', () => {
      expect(categorizeCorrection('write more tests').category).toBe('testing');
    });
    it('maps negative emoji feedback to no_emojis, including "never"', () => {
      expect(categorizeCorrection('no emojis please').rule).toBe('no_emojis');
      expect(categorizeCorrection('never use emojis').rule).toBe('no_emojis');
    });
    // The input is lower-cased first, so the old camelCase `useState` pattern
    // could never match.
    it('maps React hook feedback to hooks_usage', () => {
      expect(categorizeCorrection('stop overusing useEffect everywhere')).toEqual({ category: 'react', rule: 'hooks_usage' });
    });
    it('always returns a category and rule', () => {
      expect(categorizeCorrection('something entirely unrelated')).toEqual({ category: 'general', rule: 'preference' });
    });
  });

  describe('analyzeInput', () => {
    it('classifies corrections and approvals', () => {
      expect(analyzeInput("don't use var").type).toBe('correction');
      expect(analyzeInput('looks good to me').type).toBe('approval');
      expect(analyzeInput('build a parser').type).toBeNull();
    });
    it('does not throw on empty input', () => {
      expect(analyzeInput('')).toEqual({ type: null, confidence: 0 });
    });
  });
});
