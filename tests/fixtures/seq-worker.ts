// Run by tests/emit-cost.test.ts as a separate process: takes sequence numbers from one producer's saved state and prints them as JSON.
// It ends the way a crash does (no clean-up) once it has them. Usage: bun seq-worker.ts <state folder> <count>
import { ProducerState, SeqSource } from "../../adapters/shared/producer-state.ts";

const [dir, count] = process.argv.slice(2);
const s = new SeqSource("shared-producer", new ProducerState(dir));
const got: number[] = [];
for (let i = 0; i < Number(count); i++) got.push(s.next());
console.log(JSON.stringify({ epoch: s.epoch, got }));
process.exit(0);
