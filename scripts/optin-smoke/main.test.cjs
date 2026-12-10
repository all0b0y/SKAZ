const assert = process.getBuiltinModule('node:assert/strict');
const fs = process.getBuiltinModule('node:fs');
const os = process.getBuiltinModule('node:os');
const path = process.getBuiltinModule('node:path');
const test = process.getBuiltinModule('node:test');
const vm = process.getBuiltinModule('node:vm');

const wrapperPath = path.join(__dirname, 'main.cjs');
const wrapperSource = fs.readFileSync(wrapperPath, 'utf8');

function executeWrapper(requested, setPath) {
  const paths = new Map();
  const exits = [];
  let productionImported = false;
  const app = {
    exit(code) {
      exits.push(code);
    },
    getPath(name) {
      return paths.get(name);
    },
    setPath(name, value) {
      setPath(name, value, paths);
    },
  };
  const sandbox = {
    __dirname,
    __filename: wrapperPath,
    process: {
      env: { SKAZ_OPTIN_SMOKE_USER_DATA: requested },
      stderr: { write() {} },
      stdout: { write() {} },
      getBuiltinModule(specifier) {
        if (specifier === 'node:module') { return { createRequire: () => load }; }
        if (specifier === 'node:fs') { return fs; }
        if (specifier === 'node:path') { return path; }
        if (specifier === 'node:child_process') { return { spawn() {} }; }
        throw new Error(`unexpected built-in: ${specifier}`);
      },
    },
  };
  function load(specifier) {
    if (specifier === 'electron') { return { app }; }
    if (specifier === './backend-env.cjs') { return { smokeBackendOptions: (_root, _command, options) => options }; }
    if (specifier.endsWith(path.join('dist', 'main', 'main.js'))) {
      productionImported = true;
      return {};
    }
    throw new Error(`unexpected module: ${specifier}`);
  }

  vm.runInNewContext(wrapperSource, sandbox, { filename: wrapperPath });
  return { exits, productionImported, paths };
}

void test('refuses before production import when the session directory cannot be created', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skaz-optin-refuse-'));
  try {
    fs.writeFileSync(path.join(profile, 'session'), 'not a directory');
    const result = executeWrapper(profile, (name, value, paths) => {
      paths.set(name, value);
    });

    assert.deepEqual(result.exits, [97]);
    assert.equal(result.productionImported, false);
    assert.equal(fs.existsSync(path.join(profile, 'data', 'skaz.sqlite3')), false);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

void test('refuses before production import when Electron rejects userData relocation', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skaz-optin-userdata-refuse-'));
  try {
    assert.doesNotThrow(() => {
      const result = executeWrapper(profile, (name, value, paths) => {
        if (name === 'userData') { throw new Error('relocation rejected'); }
        paths.set(name, value);
      });
      assert.deepEqual(result.exits, [97]);
      assert.equal(result.productionImported, false);
    });
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

void test('loads production only after relocating all three Electron folders', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skaz-optin-accept-'));
  try {
    const result = executeWrapper(profile, (name, value, paths) => {
      paths.set(name, value);
    });
    const home = fs.realpathSync(profile);
    assert.deepEqual(result.exits, []);
    assert.equal(result.productionImported, true);
    assert.deepEqual(Object.fromEntries(result.paths), {
      userData: home, sessionData: path.join(home, 'session'), documents: path.join(home, 'Documents'),
    });
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
