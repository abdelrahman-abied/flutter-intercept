// Bundles the extension (proxy + mockttp included) and, with --tests, the integration-test harness.
// Copies the webview bundle (packages/webview/dist) to dist/webview/.
import { build } from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const here = path.dirname(fileURLToPath(import.meta.url));
const withTests = process.argv.includes('--tests');
const dev = process.argv.includes('--dev');
const withSmoke = withTests || process.argv.includes('--smoke');

// Optional/lazy native or wasm deps of mockttp's tree that are never needed in the extension host:
// - tls-impersonate: native, only for upstream TLS fingerprint mirroring (off); loaded in try/catch.
// - brotli-wasm / zstd-codec: http-encoding fallbacks used only when Node lacks zlib brotli/zstd.
// - bufferutil / utf-8-validate: optional ws accelerators, loaded in try/catch.
const optionalExternals = ['tls-impersonate', 'brotli-wasm', 'zstd-codec', 'bufferutil', 'utf-8-validate'];

// Modules on code paths InterceptProxy can never hit, replaced by stubs that throw if ever used.
// See stubs/*.js for the reasoning; each stub may only be imported by the listed mockttp files.
const stubs = {
  'pac-proxy-agent': { file: 'stubs/upstream-proxy-agent.js', importers: ['mockttp/dist/rules/http-agents.js'] },
  'socks-proxy-agent': { file: 'stubs/upstream-proxy-agent.js', importers: ['mockttp/dist/rules/http-agents.js'] },
  'https-proxy-agent': { file: 'stubs/upstream-proxy-agent.js', importers: ['mockttp/dist/rules/http-agents.js'] },
  // PERF-2 #4: the MCP SDK's Zod 3 compatibility paths (every schema here is Zod 4).
  'zod/v3': { file: 'stubs/zod-v3.js', importers: ['@modelcontextprotocol/sdk/dist/esm/server/zod-compat.js'] },
  'zod-to-json-schema': { file: 'stubs/zod-v3.js', importers: ['@modelcontextprotocol/sdk/dist/esm/server/zod-json-schema-compat.js'] },
};
const stubPlugin = {
  name: 'flutter-intercept-stubs',
  setup(b) {
    const filter = new RegExp(`^(${Object.keys(stubs).map((s) => s.replace(/[-/]/g, '\\$&')).join('|')})$`);
    b.onResolve({ filter }, (args) => {
      const stub = stubs[args.path];
      const importer = args.importer.replace(/\\/g, '/');
      if (!stub.importers.some((i) => importer.endsWith(`/node_modules/${i}`))) {
        return { errors: [{ text: `stubbed module '${args.path}' imported from unexpected ${args.importer}; re-check stubs/` }] };
      }
      return { path: path.join(here, stub.file) };
    });
  },
};

// PERF-1 #7: zod v4 re-exports ~40 locale files (`z.locales`) that nothing here uses; only `en` (its default error map,
// imported by zod itself) stays. The stub keeps the `locales` namespace with `en` only.
const zodLocalesPlugin = {
  name: 'flutter-intercept-zod-locales',
  setup(b) {
    b.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({ contents: 'export { default as en } from "./en.js";\n', loader: 'js' }));
  },
};

// PERF-3: the collection importer only reads YAML (src/mocks/yaml.ts uses `load` and `JSON_SCHEMA`). js-yaml's `exports`
// block deep imports, so `js-yaml` resolves to this shim with the loader and the JSON schema only: its writer
// (dumper.js) stays out of the bundle. Tests (vitest) load the full package; the behaviour is the same.
const jsYamlLoaderOnlyPlugin = {
  name: 'flutter-intercept-js-yaml-loader-only',
  setup(b) {
    b.onResolve({ filter: /^js-yaml$/ }, () => ({ path: 'js-yaml', namespace: 'fi-js-yaml' }));
    b.onLoad({ filter: /.*/, namespace: 'fi-js-yaml' }, () => {
      const lib = path.join(path.dirname(createRequire(import.meta.url).resolve('js-yaml')), 'lib'); // the CommonJS entry
      return {
        contents: `module.exports = { load: require(${JSON.stringify(path.join(lib, 'loader.js'))}).load, JSON_SCHEMA: require(${JSON.stringify(path.join(lib, 'schema', 'json.js'))}) };\n`,
        loader: 'js',
        resolveDir: lib,
      };
    });
  },
};

/**
 * CONTRACTS §26.11: the MCP server and the tools' schemas (SDK, ajv, hono, Zod) are their own file, loaded after activation. In
 * the source they are ordinary lazy imports; in dist/extension.js both of them read dist/mcp.js.
 */
const mcpBundlePlugin = {
  name: 'flutter-intercept-mcp-bundle',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/(server|schema)$/ }, (args) => {
      if (args.kind !== 'dynamic-import' || !/[\\/]src[\\/]agent[\\/](api|mcp[\\/]register)\.ts$/.test(args.importer)) return undefined;
      return { path: './mcp.js', external: true };
    });
  },
};

/** Bundle budgets (PERF-1 #7, PERF-2 #4): fail the build when the extension grows past them or a locale / Zod 3 slips back in.
 * CONTRACTS §21.13 (0.15.0) / PERF-3: 2 550 000 → 2 675 000 on purpose for collection mocks (2 652 908 measured with
 * js-yaml's loader only, + 20 KB); 2 700 000 after the REVIEW-15 fixes and §21.15 / §21.16 (2 678 420 + 20 KB,
 * docs/PERF-3.md §6). 0.16.0 (CONTRACTS §22–§24: store, resources, snapshots, agent tools, Record → Mock, drift,
 * sign-in, body examples, dynamic values, Swagger 2.0 / Insomnia / Bruno, the proxy's rule index and handler action):
 * 3 000 000 while the release was built, then 2 990 000 (2 965 016 measured + 20 KB, docs/PERF-4.md §3.4; all of the
 * +286 543 bytes is first-party code, no new dependency). 0.17.0 (CONTRACTS §25: body files, multipart, traffic issues,
 * comparing, launch times, agent inputs): 3 060 000 while the release was built, then 3 035 000 (3 015 182 measured +
 * 20 KB, docs/PERF-7.md). 0.18.0 (CONTRACTS §26.11): 2 624 000, the MCP server moved to dist/mcp.js
 * (2 603 718 and 567 545 measured + 20 KB). 0.19.0 (CONTRACTS §27): 2 718 000 and 598 000
 * (2 697 279 and 577 549 measured + 20 KB). 0.20.0 (CONTRACTS §28: the reasons for no traffic, the report, the sample):
 * 2 777 000 (2 756 986 measured + 20 KB).
 * Raise them again only on purpose. */
const MAX_EXTENSION_BYTES = 2_777_000;
const MAX_MCP_BYTES = 598_000;
function assertBudget(metafile, outfile, max) {
  const out = Object.entries(metafile.outputs).find(([k]) => k.endsWith(outfile));
  const bytes = out ? out[1].bytes : 0;
  const locales = Object.keys(metafile.inputs).filter((f) => /zod\/v4\/locales\/(?!en\.js$|index\.js$)/.test(f));
  if (locales.length) {
    console.error(`bundle contains zod locales (the zod-locales stub stopped matching?):\n  ${locales.slice(0, 5).join('\n  ')}`);
    process.exit(1);
  }
  const zod3 = Object.keys(metafile.inputs).filter((f) => /node_modules\/(zod\/v3|zod-to-json-schema)\//.test(f));
  if (zod3.length) {
    console.error(`bundle contains Zod 3 (the zod/v3 stub stopped matching? PERF-2 #4):\n  ${zod3.slice(0, 5).join('\n  ')}`);
    process.exit(1);
  }
  if (bytes > max) {
    console.error(`${outfile} is ${bytes} bytes, over the ${max} budget (PERF-1 #7): find what grew (dist/meta.json) or raise the budget on purpose`);
    process.exit(1);
  }
  console.log(`${outfile}: ${bytes} bytes (budget ${max})`);
}

// Never let these back into the bundle (mockttp's admin server / remote client / PAC engine).
const forbidden = [
  /node_modules\/mockttp\/dist\/(admin|client|pluggable-admin-api)\//,
  /node_modules\/mockttp\/dist\/main\.js$/,
  /node_modules\/(graphql|express|body-parser|raw-body|@graphql-tools|@tootallnate\/quickjs-emscripten|pac-resolver|degenerator)\//,
];
/** Belongs in dist/mcp.js: one ordinary import of it in the extension's code would bring it back (CONTRACTS §26.11). */
const mcpOnly = [/node_modules\/(@modelcontextprotocol|@hono|zod|ajv|ajv-formats)\//, /src\/agent\/(schema|mcp\/server)\.ts$/];
function assertNothingForbidden(metafile, more = []) {
  const bad = Object.keys(metafile.inputs).filter((f) => [...forbidden, ...more].some((re) => re.test(f)));
  if (bad.length) {
    console.error(`bundle contains modules that must stay out (did something import 'mockttp' directly?):\n  ${bad.slice(0, 20).join('\n  ')}`);
    process.exit(1);
  }
}

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: dev ? 'inline' : 'linked',
  logLevel: 'info',
};

/** The panel, the PDF viewer it loads on demand, and that library's license (CONTRACTS §26.8). */
const WEBVIEW_FILES = ['webview.js', 'webview.css', 'pdf.js', 'pdf.worker.js', 'pdf.LICENSE.txt'];

for (const p of ['../proxy/dist/index.js', '../proxy/dist/rules.js', ...WEBVIEW_FILES.map((f) => `../webview/dist/${f}`)]) {
  if (!fs.existsSync(path.join(here, p))) {
    console.error(`missing ${p}: build packages/proxy and packages/webview first (npm run build at the repo root)`);
    process.exit(1);
  }
}

await build({
  ...common,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  external: ['vscode', ...optionalExternals],
  minify: !dev,
  keepNames: true,
  metafile: true,
  // `import()` stays a `require` of the file beside it: nothing to resolve against but dist/.
  supported: { 'dynamic-import': false },
  plugins: [mcpBundlePlugin, stubPlugin, zodLocalesPlugin, jsYamlLoaderOnlyPlugin],
}).then((r) => {
  fs.writeFileSync(path.join(here, 'dist', 'meta.json'), JSON.stringify(r.metafile));
  assertNothingForbidden(r.metafile, mcpOnly);
  if (!dev) assertBudget(r.metafile, 'dist/extension.js', MAX_EXTENSION_BYTES);
});

await build({
  ...common,
  entryPoints: ['src/agent/mcp/bundle.ts'],
  outfile: 'dist/mcp.js',
  minify: !dev,
  keepNames: true,
  metafile: true,
  plugins: [stubPlugin, zodLocalesPlugin],
}).then((r) => {
  assertNothingForbidden(r.metafile, [/node_modules\/mockttp\//, /proxy\/dist\/index\.js$/]);
  if (!dev) assertBudget(r.metafile, 'dist/mcp.js', MAX_MCP_BYTES);
});

fs.rmSync(path.join(here, 'dist', 'webview'), { recursive: true, force: true });
fs.mkdirSync(path.join(here, 'dist', 'webview'), { recursive: true });
for (const f of WEBVIEW_FILES) fs.copyFileSync(path.join(here, '..', 'webview', 'dist', f), path.join(here, 'dist', 'webview', f));

if (withTests) {
  // runTest.js runs in plain Node and launches VS Code; suite/index.js runs inside VS Code.
  await build({ ...common, entryPoints: ['test/integration/runTest.ts'], outfile: 'dist-test/runTest.js', external: ['vscode'] });
  await build({ ...common, entryPoints: ['test/integration/suite/index.ts'], outfile: 'dist-test/suite/index.js', external: ['vscode', ...optionalExternals], plugins: [stubPlugin, zodLocalesPlugin, jsYamlLoaderOnlyPlugin] });
}

if (withSmoke) {
  // Same options as dist/extension.js (minified, stubs), but runnable in plain Node.
  await build({
    ...common,
    entryPoints: ['test/bundle/smoke.ts'],
    outfile: 'dist-test/bundle-smoke.js',
    external: [...optionalExternals],
    minify: !dev,
    keepNames: true,
    metafile: true,
    plugins: [stubPlugin, zodLocalesPlugin, jsYamlLoaderOnlyPlugin],
  }).then((r) => assertNothingForbidden(r.metafile));
}
