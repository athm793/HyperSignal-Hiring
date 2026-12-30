// Loaded by scripts/test.mjs into every test file's process, before the file itself: a database of its own.
// With one shared by all, a row left behind by one file made another fail, depending on their order.
import { join } from "node:path";

if (process.env.NODE_TEST_CONTEXT && !process.env.TEST_DB_SET) {
  process.env.TEST_DB_SET = "1";   // a program the test starts keeps using the test's database
  process.env.SIGNAL_DB = join(process.env.TEST_DIR, `${process.pid}.db`);
}
