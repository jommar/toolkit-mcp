import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const scratch = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
const temporaryRoots: string[] = [];
const nodeModules = path.join(ROOT, 'node_modules');

function makeProject(): string {
  const parent = mkdtempSync(path.join(scratch, 'tooling-contract-'));
  temporaryRoots.push(parent);
  const project = path.join(parent, 'project');
  mkdirSync(project);
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({ private: true, type: 'module', scripts: pkg.scripts }, null, 2) + '\n',
  );
  for (const name of ['eslint.config.mjs', '.prettierrc.json', '.prettierignore', '.gitignore', 'scripts']) {
    const source = path.join(ROOT, name);
    if (existsSync(source)) cpSync(source, path.join(project, name), { recursive: true });
  }
  mkdirSync(path.join(project, 'node_modules'));
  for (const entry of readdirSync(nodeModules)) {
    symlinkSync(path.join(nodeModules, entry), path.join(project, 'node_modules', entry));
  }
  return project;
}

function put(project: string, name: string, contents: string): void {
  const file = path.join(project, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function read(project: string, name: string): string {
  return readFileSync(path.join(project, name), 'utf8');
}

function run(project: string, script: string, ...targets: string[]) {
  const result = spawnSync('npm', ['run', script, ...(targets.length ? ['--', ...targets] : [])], {
    cwd: project,
    encoding: 'utf8',
    timeout: 30000,
    env: { PATH: process.env.PATH, HOME: path.dirname(project), CI: '1', NO_COLOR: '1' },
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

type LintConfig = {
  languageOptions: {
    globals: Record<string, unknown>;
    parserOptions?: { project?: unknown; projectService?: unknown };
  };
};
type Linter = {
  calculateConfigForFile(file: string): Promise<LintConfig>;
  lintText(
    text: string,
    options: { filePath: string },
  ): Promise<Array<{ messages: Array<{ ruleId: string | null; severity: number }> }>>;
  isPathIgnored(file: string): Promise<boolean>;
};

async function linter(): Promise<Linter> {
  const packageName = 'eslint';
  const eslint = (await import(packageName)) as { ESLint: new (options: { cwd: string }) => Linter };
  return new eslint.ESLint({ cwd: ROOT });
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('repository tooling contract', () => {
  it('source TS configuration accepts Node and reports real TS violations without test globals', async () => {
    const lint = await linter();
    const config = await lint.calculateConfigForFile('src/mcp-config.ts');
    expect(config.languageOptions.globals).toHaveProperty('process');
    expect(config.languageOptions.globals).not.toHaveProperty('describe');
    const [result] = await lint.lintText('const unused: any = process.cwd();\n', { filePath: 'src/mcp-config.ts' });
    expect(result.messages.filter((message) => message.severity === 2).map((message) => message.ruleId)).toEqual(
      expect.arrayContaining(['@typescript-eslint/no-explicit-any', '@typescript-eslint/no-unused-vars']),
    );
    expect(result.messages.some((message) => message.ruleId === null)).toBe(false);
    const [valid] = await lint.lintText('const value: string = process.cwd();\nconsole.log(value);\n', {
      filePath: 'src/mcp-config.ts',
    });
    expect(valid.messages).toEqual([]);
  });

  it('test fixture and root configuration retain TS rules but only tests get Vitest globals', async () => {
    const lint = await linter();
    for (const [file, isTest] of [
      ['src/mcp-config.test.ts', true],
      ['src/__fixtures__/mcp.ts', false],
      ['vitest.config.ts', false],
    ] as const) {
      const config = await lint.calculateConfigForFile(file);
      expect(config.languageOptions.globals).toHaveProperty('process');
      expect(Object.hasOwn(config.languageOptions.globals, 'describe')).toBe(isTest);
      expect(config.languageOptions.parserOptions?.project).toBeFalsy();
      expect(config.languageOptions.parserOptions?.projectService).toBeFalsy();
      const [result] = await lint.lintText('const unused: any = process.cwd();\n', { filePath: file });
      expect(result.messages.filter((message) => message.severity === 2).map((message) => message.ruleId)).toEqual(
        expect.arrayContaining(['@typescript-eslint/no-explicit-any', '@typescript-eslint/no-unused-vars']),
      );
      expect(result.messages.some((message) => message.ruleId === null)).toBe(false);
    }
  });

  it('explicit file versus entire repository selects only named files and refuses missing targets', () => {
    const project = makeProject();
    put(project, 'src/selected.ts', 'export const selected = 1;\n');
    put(project, 'src/sibling.ts', 'export const sibling:any="bad";\n');
    for (const [scoped, all] of [
      ['lint', 'lint:all'],
      ['format:check', 'format:check:all'],
    ]) {
      expect(run(project, scoped, 'src/selected.ts').status).toBe(0);
      const full = run(project, all);
      expect(full.status).not.toBe(0);
      expect(full.output).toContain('sibling.ts');
      expect(run(project, scoped, 'src/does-not-exist.ts').status).not.toBe(0);
    }
    for (const script of ['lint', 'lint:fix', 'format:check', 'format']) {
      const empty = run(project, script);
      expect(empty.status).not.toBe(0);
      expect(empty.output).not.toContain('sibling.ts');
      expect(run(project, script, 'src/does-not-exist.ts').status).not.toBe(0);
    }
  }, 60000);

  it('protected paths and maintained scope survive full and explicit writes', async () => {
    const lint = await linter();
    const prettierName = 'prettier';
    const prettier = (await import(prettierName)) as {
      getFileInfo(file: string, options: { ignorePath: string; resolveConfig: boolean }): Promise<{ ignored: boolean }>;
    };
    const protectedPaths = [
      'dist/sentinel.ts',
      'node_modules/synthetic/sentinel.ts',
      'coverage/sentinel.ts',
      '.orchestrator/sentinel.ts',
      '.env',
      '.env.secret',
      'package-lock.json',
    ];
    for (const file of protectedPaths) {
      expect(await lint.isPathIgnored(file), `ESLint ${file}`).toBe(true);
      expect(
        (
          await prettier.getFileInfo(path.join(ROOT, file), {
            ignorePath: path.join(ROOT, '.prettierignore'),
            resolveConfig: false,
          })
        ).ignored,
        `Prettier ${file}`,
      ).toBe(true);
    }
    for (const file of ['src/mcp-config.ts', 'src/mcp-config.test.ts', 'src/__fixtures__/mcp.ts', 'vitest.config.ts']) {
      expect(await lint.isPathIgnored(file), `ESLint ${file}`).toBe(false);
    }
    for (const file of [
      'src/mcp-config.ts',
      'src/mcp-config.test.ts',
      'src/__fixtures__/mcp.ts',
      'docs/example.md',
      'skills/example.md',
      '.prettierrc.json',
    ]) {
      expect(
        (
          await prettier.getFileInfo(path.join(ROOT, file), {
            ignorePath: path.join(ROOT, '.prettierignore'),
            resolveConfig: false,
          })
        ).ignored,
        `Prettier ${file}`,
      ).toBe(false);
    }
    const project = makeProject();
    const bad = 'const unused:any="DO_NOT_REWRITE";\n';
    for (const file of protectedPaths) put(project, file, bad);
    put(project, 'src/selected.ts', 'export const selected = 1;\n');
    const external = path.join(path.dirname(project), 'external');
    mkdirSync(external);
    writeFileSync(path.join(external, 'sentinel.ts'), bad);
    symlinkSync(external, path.join(project, 'external-link'));
    put(project, '.git', 'gitdir: ../external\n');
    for (const script of ['lint:fix:all', 'format:all']) {
      const result = run(project, script);
      expect(result.status).toBe(0);
      expect(result.output).not.toContain('sentinel.ts');
    }
    for (const script of ['lint:fix', 'format']) {
      for (const file of protectedPaths) expect(run(project, script, file).status, `${script} ${file}`).toBe(0);
    }
    for (const file of protectedPaths) expect(read(project, file), file).toBe(bad);
    expect(readFileSync(path.join(external, 'sentinel.ts'), 'utf8')).toBe(bad);
    expect(read(project, '.git')).toBe('gitdir: ../external\n');
  }, 120000);

  it('full formatter checks discover maintained fixtures, docs, and served skills', () => {
    const project = makeProject();
    put(project, 'src/__fixtures__/probe.ts', 'export const probe="bad";\n');
    put(project, 'docs/probe.json', '{"probe":"bad"}\n');
    put(project, 'skills/probe.md', '#   Heading\n');
    const result = run(project, 'format:check:all');
    expect(result.status).not.toBe(0);
    for (const file of ['src/__fixtures__/probe.ts', 'docs/probe.json', 'skills/probe.md']) {
      expect(result.output).toContain(file);
    }
  }, 60000);

  it('nonwriting checks fail on defects without changing selected or unselected bytes', () => {
    const project = makeProject();
    const bad = 'export const value:any="bad";\n';
    put(project, 'src/bad.ts', bad);
    put(project, 'src/unselected.ts', bad);
    for (const script of ['lint', 'format:check']) {
      const result = run(project, script, 'src/bad.ts');
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('bad.ts');
    }
    for (const script of ['lint:all', 'format:check:all']) {
      const result = run(project, script);
      expect(result.status).not.toBe(0);
      expect(result.output).toContain('bad.ts');
    }
    expect(read(project, 'src/bad.ts')).toBe(bad);
    expect(read(project, 'src/unselected.ts')).toBe(bad);
    expect(existsSync(path.join(project, '.eslintcache'))).toBe(false);
  }, 60000);

  it('scoped writes and deterministic formatting preserve literals and unselected files', () => {
    const project = makeProject();
    const bad = 'let value="literal  spacing";\nconsole.log(value);\n';
    put(project, 'src/selected.ts', bad);
    put(project, 'src/sibling.ts', bad);
    expect(run(project, 'lint:fix', 'src/selected.ts').status).toBe(0);
    expect(run(project, 'format', 'src/selected.ts').status).toBe(0);
    const formatted = read(project, 'src/selected.ts');
    expect(formatted).toContain('const value');
    expect(formatted).toContain('literal  spacing');
    expect(read(project, 'src/sibling.ts')).toBe(bad);
    expect(run(project, 'format', 'src/selected.ts').status).toBe(0);
    expect(read(project, 'src/selected.ts')).toBe(formatted);
    expect(run(project, 'lint', 'src/selected.ts').status).toBe(0);
    expect(run(project, 'format:check', 'src/selected.ts').status).toBe(0);
  }, 60000);
});
