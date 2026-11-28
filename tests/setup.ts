// Keeps every test away from the real local state: the state folder is a fresh temporary one.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OBS_LOCAL_STATE = join(mkdtempSync(join(tmpdir(), "obs-test-state-")), "state");

// Any store path outside the system temporary folder throws, so a test that sets no store of its own cannot reach the real one.
// A test that starts the server sets a narrower guard through tests/harness.ts.
if (!process.env.OBS_TEST_GUARD) process.env.OBS_TEST_GUARD = realpathSync(tmpdir());
