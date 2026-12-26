import assert from "node:assert/strict";
import test from "node:test";
import { androidLocationPermissionErrors } from "./androidLocationPermissions.mjs";

const coarse = '<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />';
const fine = "<uses-permission\n android:name = 'android.permission.ACCESS_FINE_LOCATION' />";
const background = '<uses-permission-sdk-23 android:name="android.permission.ACCESS_BACKGROUND_LOCATION" />';

test("reads both foreground declarations and ignores disabled markup", () => {
  assert.deepEqual(androidLocationPermissionErrors(`${coarse}<!--\n${background}\n${fine} -->${fine}`), []);
  assert.match(androidLocationPermissionErrors(`${coarse}<!-- ${fine} -->`)[0], /ACCESS_FINE_LOCATION/);
});

test("rejects duplicated, capped or removed permissions and active background access", () => {
  for (const invalid of [
    coarse + coarse,
    coarse.replace("/>", 'android:maxSdkVersion="30" />'),
    coarse.replace("/>", 'tools:node="remove" />'),
  ]) {
    assert.match(androidLocationPermissionErrors(invalid + fine)[0], /ACCESS_COARSE_LOCATION/);
  }
  assert.match(androidLocationPermissionErrors(coarse + fine + background)[0], /foreground-only/);
});
