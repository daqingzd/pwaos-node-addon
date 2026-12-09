#!/usr/bin/env node
'use strict';
/**
 * build-prebuilt-pkg.cjs - build the native addon in the CLIENT package
 * (@pwaos.net/runtime-client-api) and copy it into a
 * @pwaos.net/runtime-client-api-<plat>-<arch> prebuilt package payload.
 * Lives in the CLIENT package (this file is only used by the
 * runtime-client-api package family).
 *
 * Flow (2026-12-06):
 *   1. Build the addon in the client package itself (node-gyp configure +
 *      build against the platform package's include/ + lib/, same SDK a
 *      consumer install resolves). PWAOS_SDK_DIR is stripped from the
 *      environment first: a stale shell value pointing at an older SDK
 *      tree would link the addon against mismatched headers/libs (the
 *      OnDisconnected version-mismatch hazard).
 *   2. Copy the built addon into the prebuilt package payload
 *      (<pkg>/prebuilds/<os>/<arch>/pwaos_addon.node) and give it a
 *      portable RUNPATH, so it is packed and published as the
 *      install-time fallback addon.
 *
 * Usage (from the client package dir):
 *   node scripts/build-prebuilt-pkg.cjs <prebuilt-pkg-dir>
 *       e.g. npm run build:prebuilt   (wired in package.json)
 *
 * The addon is ABI-compatible with Node >= 16.12 (N-API), so a single
 * binary per platform-arch is enough (no per-Node-version split).
 * Cross-platform payloads (e.g. the win32 packages) must be built on a
 * machine of that platform - this script refuses a host/payload
 * mismatch rather than shipping a foreign-ABI binary.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// This script lives IN the client package: <client>/scripts/.
const CLIENT = path.resolve(__dirname, '..');
// Monorepo root: two levels above the client package.
const ROOT = path.resolve(CLIENT, '..', '..');

function fail(msg) {
    process.stderr.write(`build-prebuilt-pkg: ${msg}\n`);
    process.exit(1);
}

function run(cmd, args, opts) {
    const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
    if (res.status !== 0) {
        fail(`${cmd} ${args.join(' ')} failed (exit ${res.status})`);
    }
}

/**
 * node-gyp executable for the addon build. Preference order:
 *   1. the client's own devDependency install (node_modules/.bin) -
 *      this is also what npm lifecycle scripts put on PATH;
 *   2. the hoisted monorepo install;
 *   3. whatever `node-gyp` is on PATH (global install).
 */
function gypCommand() {
    const bin = process.platform === 'win32' ? 'node-gyp.cmd' : 'node-gyp';
    for (const base of [CLIENT, ROOT]) {
        const candidate = path.join(base, 'node_modules', '.bin', bin);
        if (fs.existsSync(candidate)) return candidate;
    }
    return bin; // PATH lookup
}

/**
 * Make the addon's shared-library RUNPATH portable ($ORIGIN-relative).
 *
 * A prebuilt addon is built on ONE machine and loaded on ANOTHER, and
 * glibc reads LD_LIBRARY_PATH at process STARTUP - so runtime.cjs's
 * in-process LD_LIBRARY_PATH prepending does NOT affect dlopen in the
 * loading process. The addon must therefore find
 * libpwaos_runtime_api.so through its own RUNPATH. $ORIGIN is the
 * addon's dir (<pkg>/prebuilds/<os>/<arch>), so up4 = the dir holding
 * the prebuilt pkg and up5 = packages/ in the monorepo (verified by
 * loading the patched binary in BOTH layouts):
 *
 *   1. consumer install: node_modules/@pwaos.net/<pkg>/prebuilds/... ->
 *      up4 = node_modules/@pwaos.net/, where the platform payload pkg
 *      sits as a SIBLING of the prebuilt pkg;
 *   2. monorepo dev-link: packages/runtime-client-api/<pkg>/... ->
 *      up5 = packages/, where the platform pkg lives NESTED inside
 *      packages/runtime/ (harmless no-match in consumers).
 *
 * Windows DLL search uses PATH at LoadLibrary time (in-process PATH
 * mutation works), so no fixup is needed there.
 */
function fixRunpath(addonPath, suffix) {
    if (process.platform !== 'linux') return;
    const entries = [
        `$ORIGIN/../../../../runtime-${suffix}/lib/linux`,
        `$ORIGIN/../../../../../runtime/runtime-${suffix}/lib/linux`,
    ].join(':');
    const res = spawnSync('patchelf', ['--set-rpath', entries, addonPath], {
        stdio: 'pipe', encoding: 'utf8',
    });
    if (res.error || res.status !== 0) {
        fail(`patchelf --set-rpath failed for ${addonPath}` +
            (res.stderr ? `\n  ${res.stderr.trim()}` : '') +
            '\n  install it with: apt-get install -y patchelf');
    }
}

/**
 * <os>/<arch> pair for a platform-arch package name suffix. The npm
 * package suffix uses the conventional 'x86' spelling while Node's
 * process.arch (and therefore the prebuilds/ directory layout the
 * resolver searches) uses 'ia32' - normalized here.
 */
function osArchFromSuffix(suffix) {
    const idx = suffix.indexOf('-');
    if (idx <= 0) fail(`unexpected platform-arch suffix: ${suffix}`);
    const osName = suffix.slice(0, idx);
    const arch = suffix.slice(idx + 1) === 'x86' ? 'ia32'
        : suffix.slice(idx + 1);
    return [osName, arch];
}

function main() {
    const pkgDir = path.resolve(process.cwd(),
        process.argv[2] || fail('missing <package-dir> argument'));
    if (!fs.existsSync(path.join(pkgDir, 'package.json'))) {
        fail(`not a package dir: ${pkgDir}`);
    }
    const pkg = require(path.join(pkgDir, 'package.json'));
    const m = /^@pwaos\.net\/runtime-client-api-(.+)$/.exec(pkg.name);
    if (!m) fail(`unexpected package name: ${pkg.name}`);
    const [osName, arch] = osArchFromSuffix(m[1]);

    // The addon is built on THIS host; refuse a host/payload mismatch
    // instead of shipping a foreign-ABI binary (win32 payloads must be
    // built on Windows).
    if (osName !== process.platform) {
        fail(`package ${pkg.name} is for ${osName} but this host is ` +
            `${process.platform} - build it on a ${osName} machine`);
    }

    // 1. Build the addon in the client package. PWAOS_SDK_DIR is
    //    stripped: a stale shell value pointing at an older SDK tree
    //    overrides SDK resolution and links the addon against
    //    mismatched headers/libs (version-mismatch hazard). resolve-sdk
    //    then finds the monorepo platform package - the same SDK a
    //    consumer install resolves.
    const env = { ...process.env };
    delete env.PWAOS_SDK_DIR;
    const gyp = gypCommand();
    run(gyp, ['configure'], { cwd: CLIENT, env,
        shell: process.platform === 'win32' });
    run(gyp, ['build'], { cwd: CLIENT, env,
        shell: process.platform === 'win32' });

    const built = path.join(CLIENT, 'build', 'Release', 'pwaos_addon.node');
    if (!fs.existsSync(built)) {
        fail(`client addon build produced no ${built}`);
    }

    // 2. Copy the built addon into the prebuilt package payload. npm
    //    files entries cannot point outside the package root (verified:
    //    they are silently dropped from the tarball), so the payload is
    //    vendored INTO the package and shipped from prebuilds/<os>/<arch>/.
    const dest = path.join(pkgDir, 'prebuilds', osName, arch,
        'pwaos_addon.node');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(built, dest);
    // Portable RUNPATH so the fallback loads without depending on the
    // build machine's absolute paths (see fixRunpath above).
    fixRunpath(dest, m[1]);
    process.stdout.write(
        `build-prebuilt-pkg: installed ${path.relative(ROOT, dest)} ` +
        `(${fs.statSync(dest).size} bytes, source ` +
        `${path.relative(ROOT, built)})\n`);
}

main();
