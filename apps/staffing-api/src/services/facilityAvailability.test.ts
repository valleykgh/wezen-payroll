import test from 'node:test';
import assert from 'node:assert/strict';
import { findFacilityAvailability, selectWorkerPool, validateAvailabilitySelection, validAvailabilityCriteria, parseWorkerPool, type AvailableWorker } from './facilityAvailability.js';

function worker(id: string, hasWorkedHere = false, isApprovedHere = false): AvailableWorker {
  return { id, firstName: id, lastName: 'Worker', email: `${id}@example.test`, role: 'CNA', city: null, state: null, hasWorkedHere, isApprovedHere, availableDateCount: 1, availabilities: [{ id: `slot-${id}`, date: '2026-11-01', shiftType: 'AM', note: null }] };
}
const criteria = { startDate: '2026-11-01', endDate: '2026-11-30', role: 'CNA', shiftTypes: ['AM'] };

test('default pool includes completed work OR facility approval, without duplicate workers', () => {
  const result = selectWorkerPool([worker('worked', true), worker('approved', false, true), worker('both', true, true), worker('new')], 'RELATED');
  assert.deepEqual(result.data.map((w) => w.id), ['worked', 'approved', 'both']);
  assert.equal(result.meta.canExpand, false);
});
test('no familiar availability offers expansion but does not expose new workers automatically', () => {
  const result = selectWorkerPool([worker('new')], 'RELATED');
  assert.deepEqual(result.data, []);
  assert.equal(result.meta.canExpand, true);
  assert.deepEqual(selectWorkerPool([worker('new')], 'WEZEN').data.map((w) => w.id), ['new']);
});
test('a direct wider-pool request cannot bypass an available familiar worker', () => {
  const result = selectWorkerPool([worker('approved', false, true), worker('new')], 'WEZEN');
  assert.deepEqual(result.data.map((w) => w.id), ['approved']);
  assert.equal(result.meta.pool, 'RELATED');
  assert.equal(result.meta.expansionDeclined, true);
});
test('name searches do not unlock expansion by hiding familiar workers', () => {
  const result = selectWorkerPool([worker('approved', false, true), worker('new')], 'WEZEN', 'new');
  assert.equal(result.data.length, 0);
  assert.equal(result.meta.canExpand, false);
  assert.equal(result.meta.relatedWorkerCount, 1);
});
test('selection validation rejects stale fallback and arbitrary worker or slot IDs', () => {
  const related = selectWorkerPool([worker('approved', false, true)], 'WEZEN');
  assert.match(validateAvailabilitySelection(related, 'WEZEN', ['new'], ['slot-new'])!, /Familiar workers/);
  assert.match(validateAvailabilitySelection(related, 'RELATED', ['stranger'], ['slot-approved'])!, /no longer eligible/);
  assert.match(validateAvailabilitySelection(related, 'RELATED', ['approved'], ['other-slot'])!, /no longer eligible/);
  assert.equal(validateAvailabilitySelection(related, 'RELATED', ['approved'], ['slot-approved']), null);
  const broader = selectWorkerPool([worker('new')], 'WEZEN');
  assert.equal(validateAvailabilitySelection(broader, 'WEZEN', ['new'], ['slot-new']), null);
});
test('empty results and case-insensitive full-name/email searches', () => {
  assert.deepEqual(selectWorkerPool([], 'WEZEN').data, []);
  assert.equal(selectWorkerPool([worker('Alice', true)], 'RELATED', 'ALICE WORKER').data.length, 1);
  assert.equal(selectWorkerPool([worker('Alice', true)], 'RELATED', '@EXAMPLE.TEST').data.length, 1);
});
test('invalid pools, reversed ranges, impossible dates, excessive ranges and roles are rejected', () => {
  assert.equal(parseWorkerPool(undefined), 'RELATED');
  assert.equal(parseWorkerPool('WEZEN'), 'WEZEN');
  for (const pool of ['', 'ALL', ['WEZEN'], {}]) assert.equal(parseWorkerPool(pool), null);
  assert.equal(validAvailabilityCriteria(criteria), true);
  for (const change of [{ startDate: '2026-02-30' }, { endDate: '2026-10-31' }, { endDate: '2028-11-01' }, { role: 'ADMIN' }, { shiftTypes: [] }, { shiftTypes: ['AM', 'bad'] }]) {
    assert.equal(validAvailabilityCriteria({ ...criteria, ...change }), false);
  }
});
test('database reads bind the authenticated facility and filters; names never interpolate into SQL', async () => {
  let seen = false;
  const response = await findFacilityAvailability(async (sql, ...params) => {
    seen = true;
    assert.deepEqual(params, [criteria.startDate, criteria.endDate, ['AM'], 'authenticated-facility', 'CNA']);
    assert.ok(!sql.includes('malicious-name'));
    return [worker('approved', false, true)];
  }, 'authenticated-facility', { ...criteria, q: 'malicious-name' }, 'RELATED');
  assert.equal(seen, true);
  assert.equal(response.data.length, 0);
});
