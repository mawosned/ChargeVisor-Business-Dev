import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocateCurrent, parseLoadPlan, profileId, stationProfile, verifiesStationProfile
} from './load-management-policy.mjs';

const stationA = '12345678-1234-4234-8234-123456789012';
const stationB = '12345678-1234-4234-8234-123456789013';
const group = (name, stationId, limitA = [32, 32, 32]) =>
  ({name, stationIds: [stationId], limitA, minPointA: 6, maxPointA: 16});
const plan = {
  groups: [group('Garage', stationA), group('Carport', stationB, [20, 20, 12])],
  siteLimitA: [30, 18, 25]
};
const unit = (identity, group_index, demand, reserved_a = 0, controllable = true) =>
  ({identity, group_index, demand, reserved_a, controllable});

test('Load management validates phase budgets and exclusive station membership', () => {
  assert.deepEqual(parseLoadPlan(plan), plan);
  assert.throws(() => parseLoadPlan({...plan, siteLimitA: [32, 32]}), {status: 400});
  assert.throws(() => parseLoadPlan({...plan, siteLimitA: [32, 32, '32']}), {status: 400});
  assert.throws(() => parseLoadPlan({groups: [group('A', stationA), group('B', stationA)]}), {status: 400});
  assert.throws(() => parseLoadPlan({groups: [{...plan.groups[0], minPointA: 17}]}), {status: 400});
});

test('Allocation shares one site budget by number of connectors within each group cap', () => {
  assert.deepEqual([...allocateCurrent(plan, [unit('A', 0, 2), unit('B', 1, 1)], 0)], [['A', 12], ['B', 6]]);
  assert.deepEqual([...allocateCurrent(plan, [unit('A', 0, 0), unit('B', 1, 2)], 0)], [['A', 0], ['B', 12]]);
  assert.deepEqual([...allocateCurrent({...plan, siteLimitA: null}, [unit('A', 0, 1), unit('B', 1, 1)], 0)],
    [['A', 16], ['B', 12]]);
});

test('Shortages rotate without offering currents below minimum and never spend offline reservations', () => {
  const tight = {...plan, siteLimitA: [10, 10, 10]};
  const units = [unit('A', 0, 1), unit('B', 1, 1)];
  assert.deepEqual([...allocateCurrent(tight, units, 0)], [['A', 10], ['B', 0]]);
  assert.deepEqual([...allocateCurrent(tight, units, 600000)], [['A', 0], ['B', 10]]);
  assert.deepEqual([...allocateCurrent(plan, [unit('A', 0, 3), unit('B', 1, 0, 14, false)], 0)], [['A', 0]]);
});

test('Dedicated connector-0 caps carry an indefinite zero-amp fallback and need a matching reported schedule', () => {
  const base = Date.parse('2026-12-08T00:00:00Z');
  const message = stationProfile(12, base);
  assert.equal(message.connectorId, 0);
  assert.equal(message.csChargingProfiles.chargingProfilePurpose, 'ChargePointMaxProfile');
  assert.equal(message.csChargingProfiles.chargingProfileId, profileId);
  assert.equal(message.csChargingProfiles.validTo, undefined);
  assert.equal(message.csChargingProfiles.chargingSchedule.duration, undefined);
  const periods = [{startPeriod: 0, limit: 12}, {startPeriod: 90, limit: 0}];
  const response = {status:'Accepted', connectorId:0, scheduleStart:new Date(base).toISOString(),
    chargingSchedule:{chargingRateUnit:'A', chargingSchedulePeriod:periods}};
  assert(verifiesStationProfile(response, 12, base));
  assert(!verifiesStationProfile(response, 11, base));
  assert(!verifiesStationProfile({...response, connectorId:1}, 12, base));
  assert(!verifiesStationProfile({...response, scheduleStart:new Date(base+180000).toISOString()}, 12, base));
  assert(!verifiesStationProfile({...response,
    chargingSchedule:{chargingRateUnit:'A', chargingSchedulePeriod:periods.slice(0,1)}}, 12, base));
});
