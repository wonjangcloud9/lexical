/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

// @vitest-environment node

// Root NodeState (D141) cases from the third round of an independent
// review: an overwrite of root NodeState pending (its origin missing) when
// a nested root is seeded, root NodeState that arrives as the seed's write
// is admitted, a value with its own unparse that a change of another key
// must not inspect, a seed of -0, a raw value under an escaped member name,
// and the read back after an app's edit in a read kept out of undo.

import * as Y from '@y/y';
import {
  $createParagraphNode,
  $createTextNode,
  $getEditor,
  $getRoot,
  $getState,
  $hasUpdateTag,
  $setState,
  arraySetValue,
  COLLABORATION_TAG,
  createEditor,
  createState,
  numberValue,
  stringValue,
  TextNode,
} from 'lexical';
import {expect, test} from 'vitest';

import {createYDoc, YBinding} from '../../..';
import {seedYState} from '../../../headless';
import {NODES, setup} from '../../utils/harness';

const ROOT = 'lexical-y';
const title = createState('review_r3_title', {
  parse: v => (typeof v === 'string' ? v : ''),
});
const $one = () =>
  $getRoot().append($createParagraphNode().append($createTextNode('one')));
const $content = () => $getRoot().getTextContent();
const $title = () => $getState($getRoot(), title);
function pending(doc: ReturnType<typeof createYDoc>, root?: Y.Node) {
  const editor = createEditor({
    nodes: NODES,
    onError: e => {
      throw e;
    },
    onWarn: () => {},
  });
  const binding = new YBinding(editor, doc, {
    onStatus: null,
    root,
    schemaVersion: 1,
  });
  binding.start();
  editor.update(
    () => {
      $one();
      $setState($getRoot(), title, 'initial');
    },
    {discrete: true},
  );
  return {binding, editor};
}

for (const gc of [false, true]) {
  test(`receive an overwrite of metadata, but not its origin, before a nested seed (gc ${gc})`, () => {
    const base = createYDoc(null, {gc});
    base.clientID = 65;
    base.get('app').setAttr('editor', new Y.Node('editor-root'));
    const rootOf = (d: Y.Doc) => d.get('app').getAttr('editor') as Y.Node;
    const bytes = Y.encodeStateAsUpdate(base);
    const a = createYDoc(bytes, {gc});
    const b = createYDoc(bytes, {gc});
    a.clientID = 70;
    b.clientID = 71;
    const aa = pending(a, rootOf(a));
    aa.binding.initialize();
    const clocks = Y.encodeStateVector(a);
    aa.editor.update(() => $setState($getRoot(), title, 'other'), {
      discrete: true,
    });
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, clocks));
    expect(rootOf(b).getAttr('s:review_r3_title')).toBeUndefined();
    expect(b.store.pendingStructs).not.toBeNull();
    const bb = pending(b, rootOf(b));
    bb.binding.initialize();
    const fromA = Y.encodeStateAsUpdate(a);
    const fromB = Y.encodeStateAsUpdate(b);
    Y.applyUpdate(b, fromA);
    Y.applyUpdate(a, fromB);
    expect(aa.editor.getEditorState().read($content)).toBe('one');
    expect(bb.editor.getEditorState().read($content)).toBe('one');
  });

  test(`initialize does not override metadata delivered before its guarded write (gc ${gc})`, () => {
    const remote = createYDoc(null, {gc});
    remote.clientID = 2;
    remote.get(ROOT).setAttr('s:review_r3_title', 'room title');
    const metadata = Y.encodeStateAsUpdate(remote);
    const doc = createYDoc(null, {gc});
    doc.clientID = 3;
    const a = pending(doc);
    const apply = () => {
      doc.off('beforeTransaction', apply);
      Y.applyUpdate(doc, metadata, 'remote');
      expect(doc.get(ROOT).getAttr('s:review_r3_title')).toBe('room title');
    };
    doc.on('beforeTransaction', apply);
    a.binding.initialize();
    expect(a.editor.getEditorState().read($content)).toBe('one');
    expect(a.editor.getEditorState().read($title)).toBe('room title');
  });

  test(`comparing an untouched opaque value does not inspect fields outside its StateConfig (gc ${gc})`, async () => {
    class Opaque {
      constructor(readonly value: string) {
        Object.defineProperty(this, 'lazy', {
          enumerable: true,
          get: () => {
            throw new Error('only unparse knows how to read this opaque value');
          },
        });
      }
    }
    const opaque = createState('review_r3_opaque', {
      isEqual: (a: Opaque | null, b: Opaque | null) => a?.value === b?.value,
      parse: (v: unknown): Opaque | null =>
        typeof v === 'string' ? new Opaque(v) : null,
      unparse: (v: Opaque | null) => v?.value ?? null,
    });
    const t = await setup($one, {gc});
    t.a.update(() => $setState($getRoot(), opaque, new Opaque('okay')));
    await t.sync();
    expect(t.b.read(() => $getState($getRoot(), opaque)?.value)).toBe('okay');
    t.a.update(() => $setState($getRoot(), title, 'unrelated'));
    await t.sync();
    expect(t.b.read($title)).toBe('unrelated');
  });
}

// A value whose stored form is the key's default (-0 for a default of 0) is
// stored as the default is, absent: a seed of -0 and a seed of 0 are the
// same bytes.
test('a seed of -0 and a seed of 0 are the same bytes (numberValue)', () => {
  const count = createState('review_r3_count', {parse: numberValue()});
  const config = {nodes: NODES, onWarn: null, schemaVersion: 1};
  const seed = (n: number) =>
    seedYState(config, () => {
      $one();
      $setState($getRoot(), count, n);
    });
  expect(seed(-0)).toEqual(seed(0));
  expect(
    createYDoc(seed(-0)).get(ROOT).getAttr('s:review_r3_count'),
  ).toBeUndefined();
});

for (const gc of [false, true]) {
  // A raw writer's value that is not `true` under an escaped member name
  // is not a member: an edit of the set keeps it (D10).
  test(`editing an escaped set keeps a raw non-member value under a member name (gc ${gc})`, async () => {
    const set = createState('\u001ereview_r3_set', {
      parse: arraySetValue(stringValue()),
    });
    const t = await setup($one, {gc});
    const raw = 's:\u001e' + JSON.stringify([set.key, 'x']);
    t.b.doc.transact(() => t.b.doc.get(ROOT).setAttr(raw, 42 as never));
    await t.sync();
    t.a.update(() => $setState($getRoot(), set, ['a']));
    await t.sync();
    t.a.update(() => $setState($getRoot(), set, ['b']));
    await t.sync();
    expect(t.a.doc.get(ROOT).getAttr(raw)).toBe(42);
    expect(t.b.read(() => [...$getState($getRoot(), set)])).toEqual(['b']);
  });

  // The read back of a value an app's code set in a remote read's update
  // (D111) is written out of the undo history, as that edit is: an undo
  // undoes the author's own edit, and the stored value stays.
  test(`the read back after an app's edit in a read is not an undo step (gc ${gc})`, async () => {
    const hooks = new WeakMap<object, () => void>();
    class Hook extends TextNode {
      $config() {
        return this.config('review_r3_hook', {extends: TextNode});
      }
      selectionTransform() {
        const fn = hooks.get($getEditor());
        if (fn !== undefined && $hasUpdateTag(COLLABORATION_TAG)) {
          hooks.delete($getEditor());
          fn();
        }
      }
    }
    const widths = createState('review_r3_widths', {
      parse: (v: unknown): number[] =>
        Array.isArray(v) ? v.map(x => (typeof x === 'number' ? x : 0)) : [],
    });
    const t = await setup(
      () =>
        $getRoot().append(
          $createParagraphNode().append(new Hook('one')),
          $createParagraphNode().append($createTextNode('other')),
        ),
      {gc, nodes: [...NODES, Hook]},
    );
    t.a.update(() => {
      $getRoot().getAllTextNodes()[0].spliceText(3, 0, '!');
      $getRoot().getAllTextNodes()[0].select(1, 1);
    });
    await t.sync();
    hooks.set(t.a.editor, () =>
      // eslint-disable-next-line no-sparse-arrays
      $setState($getRoot(), widths, [1, , 3] as number[]),
    );
    t.b.update(() => $getRoot().getAllTextNodes()[1].spliceText(5, 0, '?'));
    await t.sync();
    expect(hooks.has(t.a.editor)).toBe(false);
    expect(t.a.doc.get(ROOT).getAttr('s:review_r3_widths')).toEqual([1, 0, 3]);
    t.a.undo();
    await t.sync();
    expect(
      t.a.read(() => $getRoot().getAllTextNodes()[0].getTextContent()),
    ).toBe('one');
    expect(t.a.doc.get(ROOT).getAttr('s:review_r3_widths')).toEqual([1, 0, 3]);
    expect(t.b.read(() => $getState($getRoot(), widths))).toEqual([1, 0, 3]);
  });
}
