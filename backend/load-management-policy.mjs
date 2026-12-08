import {validUuid} from './test-rfid.mjs';

export const profileId = 2147483641;
export const profileStack = 1;
export const leaseSeconds = 90;
export const renewalMs = 30000;
export const settlingMs = 12000;

export function loadError(status, message) {
  throw Object.assign(new Error(message), {status});
}

const parseLimit = value => {
  if (!Array.isArray(value) || value.length !== 3 ||
      !value.every(amps => Number.isInteger(amps) && amps >= 1 && amps <= 2000))
    loadError(400, 'Für jede Phase einen ganzzahligen Grenzwert von 1 bis 2000 A eingeben.');
  return value;
};

export function parseLoadPlan(input) {
  if (!Array.isArray(input.groups) || input.groups.length < 1 || input.groups.length > 16)
    loadError(400, 'Eine bis 16 Ladegruppen einrichten.');
  const assigned = new Set();
  const names = new Set();
  const groups = input.groups.map(group => {
    const name = typeof group?.name === 'string' ? group.name.trim() : '';
    const {stationIds, limitA, minPointA, maxPointA} = group || {};
    if (!name || name.length > 80 || names.has(name.toLowerCase()))
      loadError(400, 'Jede Ladegruppe braucht einen eindeutigen Namen.');
    if (!Array.isArray(stationIds) || stationIds.length < 1 ||
        !stationIds.every(id => validUuid(id) && id === id.toLowerCase()))
      loadError(400, 'Für jede Ladegruppe mindestens eine Ladestation auswählen.');
    for (const id of stationIds) {
      if (assigned.has(id)) loadError(400, 'Eine Ladestation kann nur einer Ladegruppe angehören.');
      assigned.add(id);
    }
    if (!Number.isInteger(minPointA) || !Number.isInteger(maxPointA) ||
        minPointA < 6 || maxPointA < minPointA || maxPointA > 80)
      loadError(400, 'Mindest- und Höchststrom je Ladepunkt prüfen (6 bis 80 A).');
    names.add(name.toLowerCase());
    return {name, stationIds, limitA: parseLimit(limitA), minPointA, maxPointA};
  });
  if (assigned.size > 64) loadError(400, 'Maximal 64 Ladestationen je Standortplan.');
  const siteLimitA = input.siteLimitA == null ? null : parseLimit(input.siteLimitA);
  return {groups, siteLimitA};
}

// A station cap in amperes is reserved on all three supply phases, including for
// unbalanced or unknown charger phase wiring. Each master shares its cap locally.
export function allocateCurrent(plan, units, instant = Date.now()) {
  const groupBudget = plan.groups.map(group => Math.min(...group.limitA));
  let siteBudget = plan.siteLimitA ? Math.min(...plan.siteLimitA) : Infinity;
  const result = new Map();
  const demanding = [];
  for (const unit of units) {
    if (unit.controllable) {
      result.set(unit.identity, 0);
      if (unit.demand > 0) demanding.push(unit);
    } else {
      groupBudget[unit.group_index] -= unit.reserved_a;
      siteBudget -= unit.reserved_a;
    }
  }
  const slots = [];
  const largestDemand = Math.max(0, ...demanding.map(unit => unit.demand));
  for (let index = 0; index < largestDemand; index++)
    for (const unit of demanding)
      if (unit.demand > index) slots.push(unit);
  if (!slots.length) return result;

  const offset = Math.floor(instant / 600000) % slots.length;
  const eligible = [];
  const take = (unit, amps) => {
    siteBudget -= amps;
    groupBudget[unit.group_index] -= amps;
    result.set(unit.identity, result.get(unit.identity) + amps);
  };
  for (const unit of [...slots.slice(offset), ...slots.slice(0, offset)]) {
    const minimum = plan.groups[unit.group_index].minPointA;
    if (Math.min(siteBudget, groupBudget[unit.group_index]) < minimum) continue;
    take(unit, minimum);
    eligible.push({unit, amps: minimum});
  }
  // Distribute the remainder only among vehicles that received their minimum.
  while (siteBudget > 0) {
    let allocated = false;
    for (const slot of eligible) {
      const {unit} = slot;
      if (Math.min(siteBudget, groupBudget[unit.group_index]) < 1 ||
          slot.amps >= plan.groups[unit.group_index].maxPointA) continue;
      take(unit, 1);
      slot.amps++;
      allocated = true;
    }
    if (!allocated) break;
  }
  return result;
}

export function stationProfile(amps, now = Date.now(), stackLevel = profileStack) {
  const startSchedule = new Date(now - 5000).toISOString();
  const chargingSchedulePeriod = [{startPeriod: 0, limit: amps}];
  if (amps > 0) chargingSchedulePeriod.push({startPeriod: leaseSeconds + 5, limit: 0});
  return {
    connectorId: 0,
    csChargingProfiles: {
      chargingProfileId: profileId,
      stackLevel,
      chargingProfilePurpose: 'ChargePointMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: {chargingRateUnit: 'A', startSchedule, chargingSchedulePeriod}
    }
  };
}

export function verifiesStationProfile(response, maximum, since) {
  const schedule = response?.chargingSchedule;
  const start = Date.parse(response?.scheduleStart ?? schedule?.startSchedule);
  const periods = schedule?.chargingSchedulePeriod;
  if (response?.status !== 'Accepted' || response.connectorId !== 0 ||
      schedule?.chargingRateUnit !== 'A' || !Number.isFinite(start) ||
      start < since - 10000 || start > Date.now() + 10000 ||
      !Array.isArray(periods) || !periods.length || periods[0]?.startPeriod !== 0)
    return false;
  const deadline = since + (leaseSeconds + 10) * 1000;
  for (const [index, period] of periods.entries()) {
    if (!Number.isInteger(period?.startPeriod) ||
        (index > 0 && period.startPeriod <= periods[index - 1].startPeriod) ||
        !Number.isFinite(period.limit) || period.limit < 0 || period.limit > maximum)
      return false;
  }
  const fallback = periods.at(-1);
  return fallback.limit === 0 && start + fallback.startPeriod * 1000 <= deadline;
}
