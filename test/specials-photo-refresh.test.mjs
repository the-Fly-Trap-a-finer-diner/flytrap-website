// A photo already on disk is not proof it is still the right photo.
//
// 2026-12-18: Kara attached the two specials' photos to the wrong items in
// Toast, the sync downloaded them, and she then swapped them back. Names,
// descriptions and prices never moved, so data.js was "unchanged", both files
// existed, and the sync reported nothing to do - the site showed the congee
// under the bhurji's name for two days. The photo bytes are part of the content
// and have to be compared like the rest of it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedPhotos } from '../.github/scripts/specials-sync.mjs';

const A = Buffer.from('congee-bytes');
const B = Buffer.from('bhurji-bytes');

test('a photo swapped in Toast is rewritten even though its file exists', () => {
  const fetched = [
    { photo: 'assets/specials/toast-the-diaspora.jpg', bytes: A },
    { photo: 'assets/specials/toast-bombay-sapphire.jpg', bytes: B },
  ];
  const onDisk = new Map([
    ['assets/specials/toast-the-diaspora.jpg', B],
    ['assets/specials/toast-bombay-sapphire.jpg', A],
  ]);
  assert.deepEqual(changedPhotos(fetched, onDisk).map((p) => p.photo), [
    'assets/specials/toast-the-diaspora.jpg',
    'assets/specials/toast-bombay-sapphire.jpg',
  ]);
});

test('identical bytes are left alone, so an unchanged week commits nothing', () => {
  const fetched = [{ photo: 'assets/specials/toast-a.jpg', bytes: A }];
  const onDisk = new Map([['assets/specials/toast-a.jpg', Buffer.from('congee-bytes')]]);
  assert.deepEqual(changedPhotos(fetched, onDisk), []);
});

test('a photo with no file yet is written', () => {
  const fetched = [{ photo: 'assets/specials/toast-new.jpg', bytes: A }];
  assert.deepEqual(changedPhotos(fetched, new Map()).map((p) => p.photo), ['assets/specials/toast-new.jpg']);
});

test('only the photo that changed is rewritten', () => {
  const fetched = [
    { photo: 'assets/specials/toast-a.jpg', bytes: A },
    { photo: 'assets/specials/toast-b.jpg', bytes: B },
  ];
  const onDisk = new Map([
    ['assets/specials/toast-a.jpg', A],
    ['assets/specials/toast-b.jpg', A],
  ]);
  assert.deepEqual(changedPhotos(fetched, onDisk).map((p) => p.photo), ['assets/specials/toast-b.jpg']);
});
