// Isolate the OS home, not the profile resolver under test.
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const { createRequire } = process.getBuiltinModule('node:module');
const loadModule = createRequire(__filename);
const { app } = loadModule('electron');
const requested = process.env.SKAZ_PROFILE_SMOKE_HOME;
if (!requested || !path.isAbsolute(requested)) { throw new Error('An isolated smoke home is required.'); }
const home = fs.realpathSync(requested);
for (const [key, value] of Object.entries({
  home, appData: path.join(home, 'Library/Application Support'), documents: path.join(home, 'Documents'),
})) {
  fs.mkdirSync(value, { recursive: true });
  app.setPath(key, value);
}
loadModule(path.resolve(__dirname, '../../dist/main/main.js'));
