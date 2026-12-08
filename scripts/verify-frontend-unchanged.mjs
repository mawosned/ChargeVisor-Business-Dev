/**
 * ChargeVisor Business V1 UI freeze.
 * User-approved baseline: public dev main 4f122a6d41338c017848b8270e3b769817366766.
 * Explicit UI-specific change requested 23 Nov 2026: Play/Pause/Stop state logic
 * and manual read-only diagnostics trigger in app-live.js ONLY.
 * 23 Nov 2026, UI-specific stability repair: 12-second OCPP polling now patches
 * only changed DOM values instead of reloading the Lumina/chart/customer view. The other 13
 * exact visual/HTML/CSS/logo/export fingerprints remain frozen below.
 * 24 Nov: user-approved management-only RFID list, filter and premium invite styling.
 * 24 Nov: user-approved shared premium action styling only (invite, PDF, charging and reset).
 * 24 Nov: approved favicon / home-screen icon metadata and four new PNGs only.
 * 26 Nov: approved sign-in screen only; preserve all other UI fingerprints.
 * 8 Dec: approved site load-management card and dialog; three changed fingerprints.
 * No design, CSS, HTML, JS application logic, branding or existing export changes
 * may silently enter backend/OCPP pull requests.
 *
 * This checker uses the exact git blob SHA-1 fingerprint for each file
 * (including whitespace). It also rejects additional root UI files/assets.
 * To intentionally change the UI, change the contract in a separately
 * approved UI-specific PR. Do NOT amend these hashes to make a backend PR pass.
 */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const baseline='4f122a6d41338c017848b8270e3b769817366766';
const files=Object.freeze({
  'app-live.js':'d30c14ef7ce55be75ccb362efae9f5a407373e91',
  'app.html':'2ffe5f5527fd655b995c9823231536b443971005',
  'app.js':'72eb69d35fb9b24e60a019bf098dc9c95fbb7aba',
  'index.html':'6ca240fe5c3bd89ba2ff076d17ef3284906cb0c2',
  'login.html':'36c709083418f55d849fe6fd7eb78cc75cab0f5c',
  'login.js':'a0e9cd533257ce87a411cb35b5b5a442c25cca69',
  'styles.css':'87be4fd8745d6592d531354fdd5080e72499acfe',
  'portal-language.js':'ae9367757d28475f4535133e223cfc050e4eb12a',
  'exports.js':'a2639522119e67194113479088c6908ff8166dd6',
  'manifest.webmanifest':'25f5a43e8891ffb8ba8a5c95f8bd1ff344fb48a6',
  'assets/favicon-32.png':'0cd48a8af91bcc6f9290685df2c106a439389716',
  'assets/apple-touch-icon.png':'e7cfcafa97678f86916f6f20e15ebabf5a2a3948',
  'assets/app-icon-192.png':'137962970adfd3f397bb2d4fcaec8fbddd69b7f3',
  'assets/app-icon-512.png':'61f6c3cccd48b74703c25d65ba0f19909df0a5a6',
  'assets/blitz-bolt.svg':'afd4e3212eb5cf3f99a4a915e16fd46775e89d1d',
  'assets/chargevisor-login-white.png':'1322e9cfd322d173508536fabd9fab4e1bc55b71',
  'assets/chargevisor-logo.svg':'b6f8ac85be4f6f4d1a08ee035249d861d4117bb2',
  'assets/login-wallbox.webp':'82e57107802b1bf6c6ed13aacd0fe04c569e2ecb',
  'assets/lumina-thumb.svg':'188e639d39002562aa7c3f6a31ad742a39564a48',
  'assets/walectra-logo.webp':'878cbd5b569e30ac92429eab4361d64abffbc500'
});

function gitBlobSha(bytes){
  return createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
}
const actualRoots=(await readdir(root)).filter(name=>/\.(?:html|css|js|webmanifest)$/.test(name)).sort();
const expectedRoots=Object.keys(files).filter(name=>!name.includes('/')).sort();
assert.deepEqual(actualRoots,expectedRoots,
  'New/removed frontend root file detected. V1 UI may not be modified in backend PRs');
const assetNames=(await readdir(resolve(root,'assets'))).sort();
const expectedAssets=Object.keys(files).filter(name=>name.startsWith('assets/'))
  .map(name=>name.slice('assets/'.length)).sort();
assert.deepEqual(assetNames,expectedAssets,'New/removed frontend asset detected');
for(const [name,expected] of Object.entries(files)){
  const bytes=await readFile(resolve(root,name));
  const actual=gitBlobSha(bytes);
  assert.equal(actual,expected,
    'FRONTEND CHANGED: '+name+' differs from approved '+baseline+' baseline. '+
    'Do not silently update frontend designs/assets with backend OCPP changes.');
}
console.log('ChargeVisor V1 UI freeze PASS: '+Object.keys(files).length+
  ' frontend files and assets match GitHub commit '+baseline.slice(0,7));
