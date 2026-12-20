import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SecureSignup } from './secure-signup';

test('professional signup opens the protected website and provides a native sign-in return path', () => {
  const html = renderToStaticMarkup(<SecureSignup kind="professional" />);
  assert.ok(html.includes('href="https://wezenstaffing.com/signup/professional"'));
  assert.ok(html.includes('target="_blank"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
  assert.ok(html.includes('href="/login/index.html"'));
  assert.ok(!html.includes('<form'));
  assert.ok(!html.includes('<input'));
  assert.ok(!html.includes('register-professional'));
});
test('facility activation follows the protected website and explains its invite requirement', () => {
  const html = renderToStaticMarkup(<SecureSignup kind="facility" />);
  assert.ok(html.includes('href="https://wezenstaffing.com/signup/facility"'));
  assert.ok(html.includes('invite code'));
  assert.ok(!html.includes('<form'));
});
