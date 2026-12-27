// Sandbox entrypoint for Panen Peluang Tenang (predicted-predictions-week-01).
//
// The make.fun sandbox is network-isolated and scores nothing this program
// computes: it only needs PREDICTED.json copied byte-identical from the
// repository root (/bot) to /output/PREDICTED.json, twice, deterministically.
// Live trading runs outside the sandbox via node/bot.mjs.
//
// Local runs (no /bot) fall back to this file's directory and ./output, so
// the copy can be verified before submitting. MAKEFUN_BOT_DIR and
// MAKEFUN_OUTPUT_DIR override both paths when set.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const botDir: string =
  process.env.MAKEFUN_BOT_DIR ?? (existsSync('/bot/PREDICTED.json') ? '/bot' : here);
const outputDir: string =
  process.env.MAKEFUN_OUTPUT_DIR ?? (botDir === '/bot' ? '/output' : join(here, 'output'));

const source = join(botDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');

// Validate shape before copying so a broken bind file fails loudly here
// instead of silently at intake. The copy itself is byte-identical.
let parsed: { handle?: unknown; order?: unknown; receipt?: { signature?: unknown } };
try {
  parsed = JSON.parse(readFileSync(source, 'utf8'));
} catch (err) {
  console.error(`PREDICTED.json missing or not valid JSON at ${source}: ${(err as Error).message}`);
  process.exit(1);
}
if (!parsed.handle || !parsed.order || !parsed.receipt?.signature) {
  console.error('PREDICTED.json must hold { handle, order, receipt } with receipt.signature');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, target);
console.log(`Copied PREDICTED.json for @${String(parsed.handle)} to ${target}`);
