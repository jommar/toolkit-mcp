import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const [mode, ...targets] = process.argv.slice(2);
const commands = {
  lint: ['eslint', 'bin/eslint.js', '--max-warnings', '0', '--no-warn-ignored'],
  'lint:fix': ['eslint', 'bin/eslint.js', '--fix', '--max-warnings', '0', '--no-warn-ignored'],
  'format:check': ['prettier', 'bin/prettier.cjs', '--with-node-modules', '--check'],
  format: ['prettier', 'bin/prettier.cjs', '--with-node-modules', '--write'],
};

if (!Object.hasOwn(commands, mode) || targets.length === 0) {
  console.error('Supply a supported tooling command and at least one file target.');
  process.exit(1);
}

const [packageName, binPath, ...options] = commands[mode];
const require = createRequire(import.meta.url);
const bin = path.join(path.dirname(require.resolve(`${packageName}/package.json`)), binPath);
const result = spawnSync(process.execPath, [bin, ...options, '--', ...targets], { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.message);
}
process.exit(result.status ?? 1);
