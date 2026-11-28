// Review 7, finding 4. How OBS_CLOSED_STREAM_IDLE_S is read, edge by edge. The rules are stated in apps/observability/hold-seconds.ts.
// Each case kills a break of one line of the parser: the not-finite test, the not-above-zero test, the rounding, the lower bound
// of 1 and the upper bound of 255.
import { expect, test } from "bun:test";
import { closedHoldSeconds } from "../apps/observability/hold-seconds";

const cases: [string | undefined, number, string][] = [
  [undefined, 10, "absent gives the default"],
  ["", 10, "empty gives the default"],
  ["abc", 10, "not a number gives the default"],
  ["0", 10, "zero gives the default, not 1"],
  ["-5", 10, "negative gives the default, not 1"],
  ["-0.5", 10, "a negative fraction gives the default"],
  ["Infinity", 10, "Infinity gives the default, not the clamp"],
  ["-Infinity", 10, "minus Infinity gives the default"],
  ["1e400", 10, "a value too big to be a number gives the default"],
  ["NaN", 10, "NaN gives the default"],
  ["1", 1, "1 stays 1"],
  ["0.5", 1, "a fraction below 1 is 1"],
  ["0.01", 1, "a tiny positive value is 1"],
  ["1.2", 2, "rounded up, not to the nearest (1.2 gives 2)"],
  ["2.4", 3, "rounded up, not to the nearest (2.4 gives 3)"],
  ["2.6", 3, "2.6 gives 3"],
  ["254", 254, "254 stays 254"],
  ["254.1", 255, "254.1 rounds up to 255"],
  ["255", 255, "255 stays 255"],
  ["256", 255, "256 is clamped to exactly 255"],
  ["99999999999", 255, "a huge finite value is clamped to 255"],
  ["1e300", 255, "1e300 is clamped to 255"],
  ["0x10", 16, "hexadecimal is read as a number: 16"],
  ["  7  ", 7, "surrounding spaces are ignored"],
];
for (const [raw, want, why] of cases) test(`OBS_CLOSED_STREAM_IDLE_S=${JSON.stringify(raw)}: ${why}`, () => { expect(closedHoldSeconds(raw)).toBe(want); });
