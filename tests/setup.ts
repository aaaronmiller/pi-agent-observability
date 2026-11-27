// Keeps every test away from the real local state: the state folder is a fresh temporary one.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OBS_LOCAL_STATE = join(mkdtempSync(join(tmpdir(), "obs-test-state-")), "state");
