import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFns } from './helpers/load-app-fns.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let id = 0;
const names = [
  '_zxmReadZipEntries',
  'zxmBytesToBase64',
  'zxmMimeFromName',
  'zxmChildren',
  'zxmDeltaToHtml',
  'convertZxmToMap',
  'parseZxm',
];
const { parseZxm } = loadFns(names, { uid: () => `zxm-test-${++id}` });

test('imports a Zhixi .zxm archive with its embedded image and right layout', async () => {
  const bytes = readFileSync(join(ROOT, 'test', 'fixtures', 'zhixi-minimal.zxm'));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const map = await parseZxm(buffer, '示例.zxm');

  assert.equal(map.title, '示例导图');
  assert.equal(map.layout, 'right');
  assert.equal(map.style, 'classic');
  assert.equal(map._foldDeclared, true);
  assert.equal(Object.keys(map.nodes).length, 4);

  const root = map.nodes[map.rootId];
  const children = Object.values(map.nodes).filter(n => n.parent === root.id);
  assert.equal(children.length, 2);
  assert.ok(children.every(n => n.side === 'right'));

  const imageNode = Object.values(map.nodes).find(n => n.image);
  assert.ok(imageNode);
  assert.match(imageNode.image, /^data:image\/png;base64,/);
  assert.equal(imageNode.imageWidth, 32);
  assert.equal(imageNode.imageHeight, 24);
  assert.equal(imageNode.imageAlt, '示例图片.png');
});
