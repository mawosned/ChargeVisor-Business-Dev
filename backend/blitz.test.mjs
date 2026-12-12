import test from "node:test";
import assert from "node:assert/strict";
import { additionalReadings } from "./blitz/telemetry.mjs";
import { settings } from "./blitz/schedules.mjs";
import { derive, secret, validSecret, features } from "./blitz/common.mjs";
test("commissioning proofs bind secrets to the session and their exact purpose", () => {
  const proof = secret();
  assert(validSecret(proof));
  assert.notEqual(derive(proof, "a", "ocpp"), derive(proof, "b", "ocpp"));
  assert.notEqual(derive(proof, "a", "ocpp"), derive(proof, "a", "recovery"));
});
test("unknown hardware capabilities and missing measurements stay null", () => {
  assert.equal(features({ capabilities: {} }).phaseSwitching, null);
  assert.equal(
    additionalReadings([
      {
        timestamp: new Date().toISOString(),
        sampledValue: [
          { measurand: "Voltage", value: "226", unit: "V", phase: "L1-L2" },
        ],
      },
    ]),
    null,
  );
  const x = additionalReadings([
    {
      timestamp: new Date().toISOString(),
      sampledValue: [{ measurand: "Temperature", value: "0", unit: "Celsius" }],
    },
  ]);
  assert.equal(x.temperatureC, 0);
  assert.deepEqual(x.volts, {});
});
test("overnight schedules keep day of start and respect the installation ceiling", () => {
  const s = {
    name: "Night",
    days: [6, 7],
    start: "23:45",
    end: "02:10",
    timezone: "Europe/Berlin",
    amps: 9,
  };
  assert.deepEqual(settings(s, { installation_a: 13 }), s);
  for (const b of [
    { amps: 14 },
    { amps: 5 },
    { days: [7, 7] },
    { timezone: "invalid/zone" },
    { start: "24:00" },
  ])
    assert.throws(() => settings({ ...s, ...b }, { installation_a: 13 }), {
      code: b.timezone ? "INVALID_TIMEZONE" : "INVALID_SCHEDULE",
    });
});
