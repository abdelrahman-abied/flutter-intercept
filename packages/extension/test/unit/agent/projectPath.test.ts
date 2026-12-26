// CONTRACTS §28.5: the project is open through a link, the services name files by their real path. Agents get the path in the project, and
// never one outside of it.
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentApi, type AgentApiDeps } from '../../../src/agent/api';
import { packageUri, projectRelative } from '../../../src/agent/samples';
import { editorPath, removeDir, tempRoot } from '../platform';

let dir: string;
let real: string;
let link: string;
beforeEach(() => {
  dir = tempRoot('fi-agent-path-');
  real = path.join(dir, 'real', 'app');
  link = path.join(dir, 'open');
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, link, 'junction'); // needs no rights on Windows
});
afterEach(() => removeDir(dir));

const REC = ['.dart_tool', 'flutter_intercept', 'recordings', 'a.json'];

function api(root: string, recorded = '') {
  const e = { id: 'e1', startedAt: 1, method: 'GET', url: 'https://a.example/x', requestHeaders: {}, state: 'completed', status: 200 };
  const host = Object.assign(new EventEmitter(), { running: true, port: 1, getExchanges: () => [e], getRules: () => [] });
  return createAgentApi({
    host, applyRules: () => undefined, clear: () => undefined, launcher: { sessions: () => [] }, projectRoot: () => root,
    getSettings: () => ({ access: 'readWrite', redactSecrets: true, interceptEnabled: true }),
    recordings: { save: async (name: string) => ({ id: 'a', name, exchanges: 1, redacted: true, createdAt: 1, path: recorded }) },
  } as unknown as AgentApiDeps);
}

describe('a project that is open through a link', () => {
  it('save_recording names the file by its path in the project', async () => {
    for (const [root, at] of [[link, real], [link, link], [real, real], [editorPath(real), real], [editorPath(link), real]]) {
      expect(await api(root, path.join(at, ...REC)).call('save_recording', { name: 'a' }), root).toMatchObject({ path: REC.join('/') });
    }
  });

  it('a path outside of it is never returned', async () => {
    const outside = [dir, path.dirname(real), `${real}-old${path.sep}a.json`, `${link}-old${path.sep}a.json`, path.join(dir, 'x.json'), path.join(real, '..', 'x.json'), `${real}${path.sep}..${path.sep}x.json`, real, link];
    for (const p of outside) {
      expect(api(link).projectPath(p), p).toBeUndefined();
      expect(await api(link, p).call('save_recording', { name: 'a' }), p).not.toHaveProperty('path');
    }
    expect(api(path.join(dir, 'gone')).projectPath(path.join(real, 'a.json'))).toBeUndefined();
  });

  it('in a text neither spelling of the folder survives', () => {
    const a = api(link);
    expect(a.scrub(`no ${path.join(real, 'lib', 'a.dart')} and ${path.join(link, 'b.dart')}`)).toBe('no lib/a.dart and b.dart');
    expect(a.scrub(`x|${real}|${link}|y`)).not.toMatch(/real|open/);
  });

  it('a model that breaks the contract is named by its path in the project, and imported by it', () => {
    for (const [root, at] of [[link, real], [link, link], [real, real], [editorPath(link), real]]) {
      const file = path.join(at, 'lib', 'm.dart');
      expect(projectRelative(file, root), root).toBe('lib/m.dart');
      expect(packageUri(file, root, 'shop'), root).toBe('package:shop/m.dart');
    }
    for (const p of [dir, real, path.join(dir, 'm.dart'), `${real}-old${path.sep}m.dart`]) expect(projectRelative(p, link), p).toBeUndefined();
  });
});
