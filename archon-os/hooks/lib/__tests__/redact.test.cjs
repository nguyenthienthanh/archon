'use strict';

// Credential-shaped strings are assembled at run time so this file does not
// itself trip a secret scanner. All values are obviously fake.
const { redactText, sanitizeForAudit, REDACTED } = require('../redact.cjs');

const GH = 'gh' + 'p_' + 'FAKEfake'.repeat(4) + 'FAKE';
const AWS = 'AK' + 'IA' + 'FAKEFAKEFAKEFAKE';

describe('redactText', () => {
  it.each([
    [`curl -H "Authorization: token ${GH}" x`, GH],
    [`echo ${AWS}`, AWS],
    ['deploy --password=' + 'hunter' + '2hunter2', 'hunter2hunter2'],
    ['api_key: "' + 'abcd' + 'efgh1234"', 'abcdefgh1234'],
    ['curl -H "Authorization: Bearer ' + 'opaque' + 'value99"', 'opaquevalue99'],
  ])('removes the credential from %j', (text, secret) => {
    const out = redactText(text);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it.each([
    'npm run token-tracker',
    'max_tokens 4096 exceeded',
    'the secret sauce is tests',
    'Error: 3 failed',
  ])('leaves prose alone: %j', (text) => {
    expect(redactText(text)).toBe(text);
  });
});

describe('sanitizeForAudit (shared with mcp-call-gate)', () => {
  it('redacts by key and by value shape', () => {
    expect(sanitizeForAudit({ password: 'x', q: GH, ok: 'fine' })).toEqual({ password: REDACTED, q: REDACTED, ok: 'fine' });
  });
});
