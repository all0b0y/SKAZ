import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const fixtureModule: unknown = require('../../../scripts/optin-smoke/backend-env.cjs');

interface SmokeFixtureOptions { env: Record<string, string> }
interface SmokeFixtureResult { env: { PYTHONPATH?: string; SKAZ_TOKEN?: string } }
type SmokeFixture = (root: string, command: string, options: SmokeFixtureOptions, fixture?: string) => SmokeFixtureResult;

function isSmokeFixture(value: unknown): value is SmokeFixture {
  return typeof value === 'function';
}

function smokeBackendOptions(root: string, command: string, options: SmokeFixtureOptions, fixture?: string) {
  if (!fixtureModule || typeof fixtureModule !== 'object' || !('smokeBackendOptions' in fixtureModule)
    || !isSmokeFixture(fixtureModule.smokeBackendOptions)) { throw new Error('Expected smoke backend fixture'); }
  const result = fixtureModule.smokeBackendOptions(root, command, options, fixture);
  if (!isSmokeFixtureResult(result)) { throw new Error('Expected smoke backend environment'); }
  return result;
}

function isSmokeFixtureResult(value: unknown): value is SmokeFixtureResult {
  if (!value || typeof value !== 'object' || !('env' in value)) { return false; }
  const { env } = value;
  return env !== null && typeof env === 'object'
    && (!('PYTHONPATH' in env) || typeof env.PYTHONPATH === 'string')
    && (!('SKAZ_TOKEN' in env) || typeof env.SKAZ_TOKEN === 'string');
}
const python = path.join(root, 'backend/.venv/bin/python');
const fixture = path.join(root, 'scripts/fake-soniox');

describe('Smoke backend uses this checkout and its known offline fixture', () => {
  it('restores the Soniox fixture after the production environment filter removed PYTHONPATH', () => {
    const options = { env: { SKAZ_SMOKE_FAKE_SONIOX: 'words', SKAZ_TOKEN: 'fixture-token' } };
    const actual = smokeBackendOptions(root, python, options, fixture);
    expect(actual.env.PYTHONPATH).toBe([fixture, path.join(root, 'backend/src')].join(path.delimiter));
    expect(actual.env.SKAZ_TOKEN).toBe('fixture-token');
    expect(options.env).not.toHaveProperty('PYTHONPATH');
  });

  it('loads this checkout rather than a shared virtualenv editable install', () => {
    const actual = smokeBackendOptions(root, python, { env: {} });
    expect(actual.env.PYTHONPATH).toBe(path.join(root, 'backend/src'));
  });

  it('refuses an unrecognised or missing fixture before a recording can reach a provider', () => {
    for (const source of ['/untrusted/python', undefined]) {
      expect(() => smokeBackendOptions(root, python, { env: { SKAZ_SMOKE_FAKE_SONIOX: 'words' } }, source)).toThrow(/fixture/i);
    }
    expect(() => smokeBackendOptions(root, python, { env: {} }, '/untrusted/python')).toThrow(/fixture/i);
  });

  it('does not change agent or media subprocesses', () => {
    const options = { env: { SKAZ_SMOKE_FAKE_SONIOX: 'words' } };
    expect(smokeBackendOptions(root, '/usr/bin/other', options, fixture)).toBe(options);
  });
});
