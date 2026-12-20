import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationRoute as route } from './notification-route';

test('worker alerts stay in worker screens and encode identifiers', () => {
  assert.equal(route('worker', { shiftId: 'shift 1', requestId: 'r' }), '/app/worker/shifts/index.html?shiftId=shift%201');
  assert.equal(route('worker', { data: { invitationId: 'i' } }), '/app/worker/shifts/index.html?invitationId=i');
  assert.equal(route('worker', {}, 'New shift opened near you'), '/app/worker/shifts/index.html');
});
test('facility alerts open the relevant request or shift', () => {
  assert.equal(route('facility', { requestId: 'r' }), '/app/facility/applicant-detail/index.html?requestId=r');
  assert.equal(route('facility', {}, 'Link: /facility/applicants?shiftId=s'), '/app/facility/shift-detail/index.html?shiftId=s');
});
test('untrusted routes cannot escape the active role or app', () => {
  for (const path of ['https://evil.example', '//evil.example', '/app/facility/index.html', '/app/worker/../../facility/index.html', '/app/worker/..%2f..%2ffacility/index.html']) {
    const result = route('worker', { route: path });
    assert.ok(result.startsWith('/app/worker/'));
  }
});


test('ICA and agreement alerts open the signing screen, including older notifications', () => {
  assert.equal(route('worker', {}, 'ICA sent for signature'), '/app/worker/agreements/index.html');
  assert.equal(route('worker', {}, 'Agreement ready to sign'), '/app/worker/agreements/index.html');
  assert.equal(route('worker', {}, 'Your physical document was approved'), '/app/worker/notifications/index.html');
  assert.equal(route('facility', {}, 'ICA signed'), '/app/facility/notifications/index.html');
});
