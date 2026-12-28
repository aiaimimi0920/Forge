import assert from 'node:assert/strict';
import test from 'node:test';
import { changes } from '../web/changes.js';

test('workbench change range trims common lines after insertions and deletions', () => {
  const a = { files: { 'main.py': 'line1\nline2\nline3\n' } };
  const b = { files: { 'main.py': 'line1\nnew\nline2\nline3\n' } };
  assert.equal(changes(a, b), 'main.py\n+ 2 │ new');
  assert.equal(changes(b, a), 'main.py\n− 2 │ new');
});

test('workbench summary includes empty files, prototype-like names and metadata changes', () => {
  const summary = changes(
    { files: { a: '', constructor: 'old' }, parents: ['parent'] },
    { files: { b: 'new' }, note: 'fix', params: { count: 3 } },
  );
  for (const s of ['a\n− 1 │ ', 'constructor\n− 1 │ old', 'b\n+ 1 │ new', 'parent', 'fix', '"count":3'])
    assert(summary.includes(s), s);
});

test('workbench bounds the preview without hiding the fact that changes were omitted', () => {
  const files = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => ['file' + i, ('x'.repeat(5000) + '\n').repeat(20)]),
  );
  const summary = changes({ files }, { files: {}, note: 'still visible' });
  assert(summary.length < 16000);
  for (const s of ['本行截断', '省略 9 行', '还有其他文件变更', 'still visible']) assert(summary.includes(s));
});
