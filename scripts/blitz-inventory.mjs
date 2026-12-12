// Feed a private JSON array on stdin. The output is a server secret.
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';

if (process.stdout.isTTY || process.stdin.isTTY) {
  throw Error('Use protected input and output files outside the repository.');
}
let source;
try {
  source = JSON.parse(readFileSync(0,'utf8'));
} catch {
  throw Error('Invalid inventory JSON');
}
if (!Array.isArray(source) || !source.length) throw Error('Expected inventory array');
const result = Object.create(null);
const counts = new Map();
for (const row of source) {
  if (!row || typeof row !== 'object') throw Error('Invalid inventory row');
  counts.set(row.deviceKey, (counts.get(row.deviceKey) || 0) + 1);
}
for (const row of source) {
  const {serialNumber: serial, model, maxCurrentA, installationLimitA,
         deviceKey, phoneHash, uniqueDeviceKey} = row;
  if (typeof serial !== 'string' || !/^(?:ks|yt)[0-9]{13}$/i.test(serial) ||
      Object.hasOwn(result, serial) || typeof model !== 'string' ||
      !model.trim() || model.length > 100 || ![16,32].includes(maxCurrentA) ||
      !Number.isInteger(installationLimitA) || installationLimitA < 6 ||
      installationLimitA > maxCurrentA || typeof deviceKey !== 'string' || !deviceKey)
    throw Error('Invalid inventory metadata');
  if (phoneHash === undefined) {
    if (uniqueDeviceKey !== true || deviceKey.length < 22 || counts.get(deviceKey) !== 1)
      throw Error('Sample devices require an approved phone fingerprint');
  } else if (typeof phoneHash !== 'string' || !/^[0-9a-f]{64}$/.test(phoneHash)) {
    throw Error('Invalid phone fingerprint');
  }
  const verifier = createHmac('sha256', deviceKey).update('blitz-device-v1/' + serial).digest('base64url');
  result[serial] = {model, maxCurrentA, installationLimitA, verifier,
    ...(phoneHash ? {phoneHash} : {uniqueDeviceKey: true})};
}
process.stdout.write(JSON.stringify(result));
