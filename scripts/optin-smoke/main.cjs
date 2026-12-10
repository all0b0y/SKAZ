// Test entry point for the contextual opt-in smoke.
//
// Electron only honours --user-data-dir as a Chromium switch; passing it after
// the application entry point does NOT relocate app.getPath('userData'), so a
// smoke launched that way would drive the user's real settings and sessions.
// This wrapper relocates the profile through the supported API before the
// production main module is loaded, and refuses to start the app at all if the
// relocation did not take effect. Nothing here reads or writes the real
// profile directory.

const path = process.getBuiltinModule('node:path');
const fs = process.getBuiltinModule('node:fs');
const { createRequire } = process.getBuiltinModule('node:module');
const loadModule = createRequire(__filename);
const { app } = loadModule('electron');

const requested = process.env.SKAZ_OPTIN_SMOKE_USER_DATA;

function refuse(reason) {
  process.stderr.write(`[optin-smoke] refusing to launch: ${reason}\n`);
  app.exit(97);
}

if (!requested) {
  refuse('SKAZ_OPTIN_SMOKE_USER_DATA is not set');
} else {
  let isolated = false;
  try {
    const target = fs.realpathSync(requested);
    const sessionTarget = path.join(target, 'session');
    fs.mkdirSync(sessionTarget, { recursive: true });
    app.setPath('userData', target);
    app.setPath('sessionData', sessionTarget);
    // Root-selection smokes must never offer the user's real Documents folder.
    const documentsTarget = path.join(target, 'Documents');
    fs.mkdirSync(documentsTarget, { recursive: true });
    app.setPath('documents', documentsTarget);
    const actualUserData = fs.realpathSync(app.getPath('userData'));
    const actualSessionData = fs.realpathSync(app.getPath('sessionData'));
    if (
      actualUserData !== target
      || actualSessionData !== fs.realpathSync(sessionTarget)
      || fs.realpathSync(app.getPath('documents')) !== fs.realpathSync(documentsTarget)
    ) {
      refuse('Electron profile paths did not match the requested isolated paths');
    } else {
      isolated = true;
      process.stdout.write(`[optin-smoke] isolated userData=${actualUserData}\n`);
    }
  } catch {
    refuse('userData/sessionData isolation could not be established');
  }
  if (isolated) {
    // Test-only injection, after profile isolation is proven. Keep the production allow-list strict:
    // the backend sees only this checkout and the one explicitly requested offline Soniox fixture.
    const childProcess = process.getBuiltinModule('node:child_process');
    const { smokeBackendOptions } = loadModule('./backend-env.cjs');
    const spawn = childProcess.spawn;
    const root = path.resolve(__dirname, '..', '..');
    childProcess.spawn = (command, args, options) => spawn(command, args,
      smokeBackendOptions(root, command, options, process.env.PYTHONPATH));
    // Loaded only after both paths are proven: importing this constructs the
    // backend manager with path.join(app.getPath('userData'), 'data').
    loadModule(path.join(__dirname, '..', '..', 'dist', 'main', 'main.js'));
  }
}
