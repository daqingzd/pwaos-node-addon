# @pwaos.net/runtime-client-api

**JavaScript wrapper for the PwaOS RuntimeClient API.**

Calls PwaOS Runtime features through a Node.js native addon and resolves the PwaOS
Runtime SDK distribution for your platform at install time. On load, it automatically
configures the dynamic-library search path, loads the native addon, and resolves the Runtime path.

---

## Installation

```sh
npm init -y
npm pkg set type=module
npm install @pwaos.net/runtime-client-api
```

This package automatically pulls in
[`@pwaos.net/runtime`](https://www.npmjs.com/package/@pwaos.net/runtime), which installs
the prebuilt Runtime SDK distribution for your platform. The native addon is built automatically
at install time; no manual compilation is required.

## Troubleshooting

### Windows: `missing any Windows SDK` even though the SDK is installed

**Symptom**

`npm install "@pwaos.net/runtime-client-api"` from a regular PowerShell or CMD
window fails with:

```text
gyp ERR! find VS - found VC++ toolset: v142
gyp ERR! find VS - missing any Windows SDK
gyp ERR! find VS could not find a version of Visual Studio 2017 or newer to use
```

Fix: Run npm install from a Native Tools Command Prompt instead of a regular
shell:

```text
cd <your-project>
npm install @pwaos.net/runtime-client-api
```

The Native Tools Command Prompt preconfigures all MSVC-related environment
variables that node-gyp needs, so the build finds the toolchain and the
installed Windows SDK automatically. 

## Platform Support

| OS      | Architecture                  | Status |
| ------- | ----------------------------- | ------ |
| Linux   | x64                           | \u2705     |
| Windows | x64 (x86 runtime via WOW64)   | \u2705     |

> Requires Node.js >= 16.12.0.

**Support:** For questions or to request the SDK for other platforms or CPU
architectures, please contact [daqingzd@pwaos.net](mailto:daqingzd@pwaos.net).

## What loading the package does

`require('@pwaos.net/runtime-client-api')` returns the native addon object
itself and, at require time:

1. **Sets up the dynamic-library search path** - the platform package's
   `lib/<os>` directory is prepended to `LD_LIBRARY_PATH` (Linux) or
   `PATH` (Windows), so `libpwaos_runtime_api.so` /
   `pwaos_runtime_api.dll` resolves everywhere (and child processes
   inherit it).
2. **Loads the native addon** - compiled at install time by the
   `install` script (`node-gyp rebuild`).
3. **Calls `pwaos_setRuntimeExecutablePath`** - bound to the installed
   platform package's runtime directory (also exported as
   `process.env.PWAOS_RUNTIME_PATH`).

## Usage

The module's export surface IS the addon - no JS wrapper layer. Call the
native API directly. See the API reference for exact signatures.

For the app lifecycle there are two integration styles:

- **`setCallback` (push)** - status changes are pushed to your callback from
  the runtime's own thread as they happen. No polling; the JS thread stays
  parked in the event loop and wakes only on a status change.
- **`pollEvent` (pull)** - your code pulls events from the instance's queue
  when it wants, yielding to the event loop between polls.

Both examples open `https://www.pwaos.net` in an 800x600 window, wait for
the app to exit, then tear down app \u2192 instance \u2192 runtime. Save as
`index.js` (ESM - add `"type": "module"` to package.json), run
`node index.js`.

### 1) PollEvent version (sync mode)

```js
import pwaos from '@pwaos.net/runtime-client-api';

const APP_URL = 'https://www.pwaos.net';

const nextEvent = async (instance) => {
  for (let n = 0; ; ) {
    const ev = instance.pollEvent();
    if (ev) return ev;
    await new Promise((r) => ((++n & 255) ? setImmediate(r) : setTimeout(r, 1)));
  }
};

await pwaos.init();

const instance = await pwaos.createInstance({
  type: pwaos.PWAOS_TYPE_INSTANCE_CREATE_INFO,
  runtimeType: pwaos.runtimeTypePwa,
  serverUrl: 'http://localhost',
  dataPath: '',
});

let app;
for (;;) {
  const ev = await nextEvent(instance);
  if (ev.type === pwaos.PWAOS_TYPE_EVENT_DATA_INSTANCE_STATUS_CHANGED) {
    if (ev.status === pwaos.Instance.instanceStatusWorking)
      app = instance.createPwa({
        type: pwaos.PWAOS_TYPE_PWA_CREATE_INFO,
        appType: pwaos.App.appTypePwa,
        appUrl: APP_URL,
        width: 800,
        height: 600,
      });
    else if (ev.status === pwaos.Instance.instanceStatusUnavailable) break;
  } else if (
    ev.type === pwaos.PWAOS_TYPE_EVENT_DATA_APP_STATUS_CHANGED &&
    ev.status === pwaos.App.appStatusStopping
  ) break;
}

if (app) instance.destroyPwa(app);
pwaos.destroyInstance(instance);
pwaos.shutDown();
```

### 2) setCallback version (async mode)

```js
import pwaos from '@pwaos.net/runtime-client-api';

const APP_URL = 'https://www.pwaos.net';

await pwaos.init();

const instance = await pwaos.createInstance({
  type: pwaos.PWAOS_TYPE_INSTANCE_CREATE_INFO,
  runtimeType: pwaos.runtimeTypePwa,
  serverUrl: 'http://localhost',
  dataPath: '',
});

let app;
try {
  // Status changes are PUSHED to the callback from the runtime's own
  // thread through an N-API threadsafe function - no polling loop, the
  // JS thread only wakes when there is work.
  await new Promise((resolve, reject) => {
    instance.setCallback((status) => {
      if (status === pwaos.Instance.instanceStatusWorking) resolve();
      else if (status === pwaos.Instance.instanceStatusUnavailable)
        reject(new Error('instanceStatusUnavailable'));
    }, null);
  });

  // Create the app on the main flow once the instance is working
  // (do not call createPwa from inside the callback).
  app = instance.createPwa({
    type: pwaos.PWAOS_TYPE_PWA_CREATE_INFO,
    appType: pwaos.App.appTypePwa,
    appUrl: APP_URL,
    width: 800,
    height: 600,
  });

  // appStatusStopping is pushed too: the application exited
  // (e.g. its window was closed). Until then this await parks the
  // program at zero CPU cost.
  await new Promise((resolve) => {
    app.setCallback((status) => {
      if (status === pwaos.App.appStatusStopping) resolve();
    }, null);
  });
} finally {
  // Clean teardown: app -> instance -> runtime.
  if (app) instance.destroyPwa(app);
  pwaos.destroyInstance(instance);
  pwaos.shutDown();
}
```

## Documentation

For the full API reference, configuration options, event list, and
advanced usage, please visit
[https://www.pwaos.net/api/index.html](https://www.pwaos.net/api/index.html).

## How Runtime Resolution Works

At require time the runtime directory is resolved in this order:

1. The installed platform subpackage
   `@pwaos.net/runtime-<platform>-<arch>/runtime` in `node_modules`
   (primary; on win32 the payload is the upstream 32-bit build, so the
   win32-x64 package serves x64 hosts via WOW64 and the `win32-x86`
   package covers ia32 hosts).
2. An upward `node_modules` walk from this module's directory, covering
   non-standard layouts.

If neither succeeds, a clear error with installation instructions is
printed to stderr and the addon keeps its build-time default - you can
always bind a directory explicitly with
`pwaos.setRuntimeExecutablePath(dir)`.

The resolution does not rely on a postinstall script, so it also works
under `--ignore-scripts`. This is the same pattern used by packages such
as esbuild, Biome, and Sentry CLI.

## Relationship to @pwaos.net/runtime

```text
Your Node.js code
  └─ require('@pwaos.net/runtime-client-api')   ← returns the native addon
       ├─ native addon: .node module (the export surface itself)
       ├─ setup at require time:
       │    dynamic-library search path + pwaos_setRuntimeExecutablePath
       └─ resolved and loaded from
            └─ @pwaos.net/runtime               ← runtime distributor
                 └─ @pwaos.net/runtime-<platform>-<arch>
                      ├─ runtime/pwaos_server   ← the actual executable
                      └─ lib/<os>/libpwaos_runtime_api.so ← linked at build
```

You should not `require('@pwaos.net/runtime')` directly. It is an internal
dependency of `@pwaos.net/runtime-client-api` that distributes Runtime
binaries by platform.

## Versioning

`@pwaos.net/runtime-client-api` declares its prebuilt fallback packages
(`@pwaos.net/runtime-client-api-<platform>-<arch>`) as `optionalDependencies`
with a caret range (`^0.2.1`), so an install resolves the **latest published
prebuilt within that minor range** (currently the newest `0.2.x`) - the same
rule used between `@pwaos.net/runtime` and `@pwaos.net/runtime-<platform>-<arch>`.

A prebuilt package's version is always **greater than** the
`@pwaos.net/runtime-client-api` version it was built from: the addon is
built in the client package and copied into the prebuilt package's
`prebuilds/<os>/<arch>/` by `scripts/build-prebuilt-pkg.cjs`
(`npm run build` inside the prebuilt package dir), then released as a
new prebuilt version.

Because the range is caret, the newest prebuilt in the same minor is
treated as ABI-compatible with any client in that minor; moving to a new
minor requires publishing a new client with an updated range.

## License

MIT
