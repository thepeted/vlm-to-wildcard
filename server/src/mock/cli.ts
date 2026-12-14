// pnpm mock-runs [out-dir]   (default: mock/ in the repo; its contents are replaced)
// Then: pnpm dev --runs-dir <out-dir>/runs, or simply pnpm dev:mock.
import { relative, resolve } from 'node:path';
import { ROOT } from '../env.ts';
import { createMockRuns, MOCK_DIR } from './mockRuns.ts';

const arg = process.argv[2];
const out = arg ? resolve(process.env.INIT_CWD ?? process.cwd(), arg) : MOCK_DIR;
let tree;
try {
  tree = await createMockRuns(out);
} catch (err) {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
}
const show = (p: string) => (p.startsWith(`${ROOT}/`) ? relative(ROOT, p) : p);
console.log(`Mock runs written to ${show(tree.runsDir)} (sources in ${show(tree.sourceDir)})`);
