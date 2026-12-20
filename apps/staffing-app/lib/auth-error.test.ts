import assert from 'node:assert/strict';
import test from 'node:test';
import { authErrorMessage } from './auth-error';

test('missing signup verification produces a readable recovery instruction', () => {
  const response = JSON.stringify({ error: { formErrors: [], fieldErrors: { turnstileToken: ['Invalid input: expected string, received undefined'], formStartedAt: ['Invalid input: expected number, received undefined'] } } });
  assert.equal(authErrorMessage(response), 'Please create your account on the secure Wezen Staffing website, then return to the app to sign in.');
});
test('known validation fields are named without exposing schema errors', () => {
  assert.equal(authErrorMessage(JSON.stringify({ error: { fieldErrors: { email: ['Invalid input'], password: ['Too small'] } } })), 'Please check your email address, password and try again.');
});
test('plain server errors remain actionable', () => {
  assert.equal(authErrorMessage('{"error":"Email already in use"}'), 'Email already in use');
  assert.equal(authErrorMessage('{"message":"Too many requests. Try later."}'), 'Too many requests. Try later.');
});
test('unknown schemas, empty responses and gateway HTML are not shown as raw diagnostics', () => {
  for (const value of ['', '<html>Bad gateway</html>', 'null', '{}', '{"error":{"fieldErrors":{"internalField":["internal details"]}}}']) {
    assert.equal(authErrorMessage(value), 'Unable to complete your request. Please try again.');
  }
});
