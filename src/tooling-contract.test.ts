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
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const scratch = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
const temporaryRoots: string[] = [];
const nodeModules = path.join(ROOT, 'node_modules');
const stringRecord = z.record(z.string(), z.string());
const manifestSchema = z.looseObject({
  type: z.string(),
  engines: z.looseObject({ node: z.string() }),
  dependencies: stringRecord,
  devDependencies: stringRecord,
  scripts: stringRecord,
  overrides: stringRecord,
});
const lockSchema = z.looseObject({ packages: z.record(z.string(), z.unknown()) });
const lockRootSchema = z.looseObject({
  dependencies: stringRecord,
  devDependencies: stringRecord,
  engines: z.looseObject({ node: z.string() }),
});
const lockEntrySchema = z.looseObject({
  version: z.string(),
  engines: z.looseObject({ node: z.string().optional() }).optional(),
  peerDependencies: stringRecord.optional(),
});

function parse(file: string): unknown {
  return JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'));
}

function makeProject(): string {
  const parent = mkdtempSync(path.join(scratch, 'tooling-contract-'));
  temporaryRoots.push(parent);
  const project = path.join(parent, 'project');
  mkdirSync(project);
  const pkg = manifestSchema.parse(parse('package.json'));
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
  rules: Record<string, [number, ...unknown[]]>;
};
type Linter = {
  calculateConfigForFile(file: string): Promise<LintConfig>;
  lintText(
    text: string,
    options: { filePath: string },
  ): Promise<Array<{ messages: Array<{ ruleId: string | null; severity: number; message: string }> }>>;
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
  it('rejects malformed manifest and lock data before accessing fields', () => {
    expect(
      manifestSchema.safeParse({
        type: 'module',
        engines: { node: '>=24' },
        dependencies: {},
        devDependencies: {},
        scripts: [],
        overrides: {},
      }).success,
    ).toBe(false);
    expect(lockSchema.safeParse({ packages: [] }).success).toBe(false);
    expect(lockRootSchema.safeParse({ dependencies: {}, devDependencies: {}, engines: { node: 24 } }).success).toBe(
      false,
    );
    expect(lockEntrySchema.safeParse({ version: '1.0.0', peerDependencies: { eslint: 10 } }).success).toBe(false);
  });

  it('dependency and cleanup boundaries preserve package contracts, compatible locks and selection', async () => {
    const pkg = manifestSchema.parse(parse('package.json'));
    const lock = lockSchema.parse(parse('package-lock.json'));
    const lockRoot = lockRootSchema.parse(lock.packages['']);
    const runtime = {
      '@modelcontextprotocol/server': '2.4.0',
      axios: '1.21.1',
      dotenv: '^16.4.5',
      he: '^1.2.0',
      marked: '18.1.1',
      zod: '4.6.7',
    };
    const originalDev = {
      '@modelcontextprotocol/client': '2.4.0',
      '@types/he': '^1.2.3',
      '@types/node': '^26',
      tsx: '^4.19.2',
      typescript: '^5.6.3',
      vitest: '^4.1.12',
    };
    const tooling = {
      '@eslint/js': '10.0.1',
      eslint: '10.16.0',
      'eslint-config-prettier': '10.1.9',
      globals: '17.15.0',
      prettier: '3.10.1',
      'typescript-eslint': '8.74.0',
    };
    const originalLocked = {
      '@modelcontextprotocol/server': '2.4.0',
      axios: '1.21.1',
      dotenv: '16.6.1',
      he: '1.2.0',
      marked: '18.1.1',
      zod: '4.6.7',
      '@modelcontextprotocol/client': '2.4.0',
      '@types/he': '1.2.3',
      '@types/node': '26.6.10',
      tsx: '4.22.4',
      typescript: '5.9.3',
      vitest: '4.1.12',
    };
    expect(pkg.type).toBe('module');
    expect(pkg.engines).toEqual({ node: '>=24' });
    expect(pkg.dependencies).toEqual(runtime);
    expect(pkg.devDependencies).toEqual({ ...originalDev, ...tooling });
    expect(pkg.overrides).toEqual({ vite: '^8.3.8' });
    expect(pkg.scripts).toMatchObject({
      mcp: 'node --import tsx src/mcp-server.ts',
      'mcp:prod': 'node dist/mcp-server.js',
      'mcp:inspect': 'npx @modelcontextprotocol/inspector node --import tsx src/mcp-server.ts',
      build: 'tsc',
      typecheck: 'tsc --noEmit',
      'typecheck:tests': 'tsc -p tsconfig.test.json',
      test: 'vitest run',
      'test:watch': 'vitest',
    });
    expect(lockRoot.dependencies).toEqual(pkg.dependencies);
    expect(lockRoot.devDependencies).toEqual(pkg.devDependencies);
    expect(lockRoot.engines).toEqual(pkg.engines);
    for (const [name, version] of Object.entries({ ...originalLocked, ...tooling })) {
      expect(lockEntrySchema.parse(lock.packages[`node_modules/${name}`]).version, `locked ${name}`).toBe(version);
      expect(lockEntrySchema.parse(parse(`node_modules/${name}/package.json`)).version, `installed ${name}`).toBe(
        version,
      );
    }
    expect(parse('tsconfig.json')).toEqual({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        outDir: 'dist',
        rootDir: 'src',
        strict: true,
        esModuleInterop: true,
        skipLibCheck: true,
        forceConsistentCasingInFileNames: true,
        declaration: true,
        sourceMap: true,
      },
      include: ['src'],
      exclude: ['node_modules', 'dist', 'src/**/*.test.ts', 'vitest.config.ts'],
    });
    expect(parse('tsconfig.test.json')).toEqual({
      extends: './tsconfig.json',
      compilerOptions: { noEmit: true, types: ['vitest/globals', 'node'] },
      include: ['src/**/*.ts'],
      exclude: ['node_modules', 'dist'],
    });
    const require = createRequire(import.meta.url);
    const estreeRequire = createRequire(require.resolve('@typescript-eslint/typescript-estree/package.json'));
    const semver = estreeRequire('semver') as { satisfies(version: string, range: string): boolean };
    const nodeVersions = ['24.0.0', readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim()];
    expect(nodeVersions[1]).toBe('26.13.1');
    for (const [name, peers] of [
      ['typescript-eslint', ['eslint', 'typescript']],
      ['@eslint/js', ['eslint']],
      ['eslint-config-prettier', ['eslint']],
    ] as const) {
      for (const peer of peers)
        expect(lockEntrySchema.parse(lock.packages[`node_modules/${name}`]).peerDependencies).toHaveProperty(peer);
    }
    for (const name of Object.keys(tooling)) {
      const entry = lockEntrySchema.parse(lock.packages[`node_modules/${name}`]);
      if (entry.engines?.node) {
        for (const nodeVersion of nodeVersions) {
          expect(semver.satisfies(nodeVersion, entry.engines.node), `${name} Node ${nodeVersion}`).toBe(true);
        }
      }
      for (const [peer, range] of Object.entries(entry.peerDependencies ?? {})) {
        if (peer === 'eslint' || peer === 'typescript') {
          expect(
            semver.satisfies(lockEntrySchema.parse(lock.packages[`node_modules/${peer}`]).version, range),
            `${name} peer ${peer}`,
          ).toBe(true);
        }
      }
    }
    const ls = spawnSync('npm', ['ls', '--all', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    expect(ls.error).toBeUndefined();
    expect(ls.status, ls.stderr).toBe(0);

    const lint = await linter();
    const prettierName = 'prettier';
    const prettier = (await import(prettierName)) as {
      getFileInfo(file: string, options: { ignorePath: string; resolveConfig: boolean }): Promise<{ ignored: boolean }>;
    };
    for (const [file, ignored] of [
      ['src/mcp-config.ts', false],
      ['src/__fixtures__/mcp.ts', false],
      ['dist/sentinel.ts', true],
      ['.orchestrator/sentinel.ts', true],
    ] as const) {
      expect(await lint.isPathIgnored(file), `ESLint ${file}`).toBe(ignored);
    }
    for (const [file, ignored] of [
      ['skills/toolkit-mcp/SKILL.md', false],
      ['docs/example.md', false],
      ['.env.secret', true],
      ['package-lock.json', true],
    ] as const) {
      const info = await prettier.getFileInfo(path.join(ROOT, file), {
        ignorePath: path.join(ROOT, '.prettierignore'),
        resolveConfig: false,
      });
      expect(info.ignored, `Prettier ${file}`).toBe(ignored);
    }
  }, 60000);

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

  it.each([
    ['scripts/tooling.mjs', 'no-unused-vars', 2, 0, ['_after', 'unused', '_caught']],
    ['src/mcp-config.ts', '@typescript-eslint/no-unused-vars', 0, 2, ['unused']],
    ['src/mcp-config.test.ts', '@typescript-eslint/no-unused-vars', 0, 2, ['unused']],
    ['src/__fixtures__/mcp.ts', '@typescript-eslint/no-unused-vars', 0, 2, ['unused']],
    ['vitest.config.ts', '@typescript-eslint/no-unused-vars', 0, 2, ['unused']],
  ])('uses the correct unused-variable rule for %s', async (file, rule, coreSeverity, tsSeverity, names) => {
    const lint = await linter();
    const config = await lint.calculateConfigForFile(file);
    expect(config.rules['no-unused-vars']?.[0] ?? 0).toBe(coreSeverity);
    expect(config.rules['@typescript-eslint/no-unused-vars']?.[0] ?? 0).toBe(tsSeverity);
    const [result] = await lint.lintText(
      'function inspect(_before, used, _after) { const unused = used; try { throw new Error(); } catch (_caught) { console.log(used); } return used; }\ninspect(1, 2, 3);\n',
      { filePath: file },
    );
    expect(result.messages.map((message) => [message.ruleId, message.severity])).toEqual(names.map(() => [rule, 2]));
    for (const [index, name] of names.entries()) expect(result.messages[index].message).toContain(`'${name}'`);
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
