// Tests for .github/scripts/toast-audit.mjs, the daily "does the live site match
// Toast" check.
//
// An audit fails two ways, and both are bad. It can cry wolf: if its idea of
// what the site should show drifts from the sync's, it alerts every morning on
// a site that is fine, and people learn to ignore it. Or it can miss things:
// the case it exists for is the 2026-12-18 photo swap, where every other check
// stayed green. The first test runs the REAL sync scripts over a payload and
// requires the audit to call the result clean; the rest break one thing at a
// time and require the audit to name it and to say where the fix is.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, cp, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedFromToast, parseDataJs, compare, isDrift } from '../.github/scripts/toast-audit.mjs';

const run = promisify(execFile);
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Specials (with a veg marker, a CRLF, a $0 add-on, soup and muffin in the
// group), a standing menu across two Toast menus, and an excluded retail group.
const PAYLOAD = {
  menus: [
    {
      name: 'Fly Trap Food',
      menuGroups: [
        {
          name: 'Weekly Specials',
          menuItems: [
            { name: 'Bombay Sapphire', price: 13.95, description: "It's a bhurji! Eggs rumbled with curried tomatoes.\r\nBrowns and toast. (v)", image: 'https://cdn.toasttab.com/sample/bombay.jpg' },
            { name: 'The Diaspora', price: 14.5, description: 'Congee with a soft egg and chili crisp.', image: 'https://cdn.toasttab.com/sample/diaspora.jpg' },
            { name: 'Patty Melt Monday', price: 12, description: 'Beef patty, rye, swiss.' },
            { name: '***ADD ON***', price: 0, description: '' },
            { name: "Soup O' The Day", price: 5.0, outOfStock: false, description: 'Leeky Potato and Cheddar🥬', modifierGroupReferences: [50] },
            { name: 'Mini Muffin', price: 0.99, description: 'Lemon Poppyseed🥬' },
          ],
        },
        {
          name: 'All Things Eggs',
          menuItems: [
            { name: 'Green Eggs and Ham', price: 14.95, description: 'Poblano pesto and jack cheese rumbled with eggs.' },
            { name: 'Veggie Rumble', price: 13.95, description: 'Red pepper, carrots, mushrooms. (v)', image: 'https://cdn.toasttab.com/img/veggie-rumble.jpg' },
          ],
        },
        { name: 'Fly Trap Swag', menuItems: [{ name: 'T-shirt', price: 25, description: 'Retail.' }] },
      ],
    },
    {
      name: 'Drinks',
      menuGroups: [{ name: 'Whistle Wetters', menuItems: [{ name: 'Arnie Palmer', price: 2.5, description: 'Half iced tea, half lemonade. (v)' }] }],
    },
  ],
  modifierGroupReferences: { 50: { referenceId: 50, name: 'Soup Sizes', modifierOptionReferences: [51, 52] } },
  modifierOptionReferences: {
    51: { referenceId: 51, name: 'Cup', price: 0.0 },
    52: { referenceId: 52, name: 'Bowl', price: 1.0 },
  },
};

const PHOTO = { 'bombay.jpg': Buffer.from('bhurji photo bytes'), 'diaspora.jpg': Buffer.from('congee photo bytes') };

// A scratch repo where the real sync scripts have already run over PAYLOAD and
// the photos they would have downloaded are on disk, i.e. a correctly synced site.
async function syncedRepo() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'flytrap-audit-')));
  await mkdir(join(dir, 'apps-script'), { recursive: true });
  await mkdir(join(dir, 'assets', 'specials'), { recursive: true });
  await mkdir(join(dir, 'docs'), { recursive: true });
  await cp(join(REPO, '.github', 'scripts'), join(dir, '.github', 'scripts'), { recursive: true });
  await cp(join(REPO, 'apps-script', 'lib'), join(dir, 'apps-script', 'lib'), { recursive: true });
  await cp(join(REPO, 'data.js'), join(dir, 'data.js'));
  const fixture = join(dir, 'payload.json');
  await writeFile(fixture, JSON.stringify(PAYLOAD));
  const env = { ...process.env, TOAST_MENUS_FIXTURE: fixture };
  await run('node', [join(dir, '.github/scripts/toast-sync.mjs')], { env, cwd: dir });
  await run('node', [join(dir, '.github/scripts/specials-sync.mjs')], { env, cwd: dir });
  await writeFile(join(dir, 'assets/specials/toast-bombay-sapphire.jpg'), PHOTO['bombay.jpg']);
  await writeFile(join(dir, 'assets/specials/toast-the-diaspora.jpg'), PHOTO['diaspora.jpg']);
  const images = join(dir, 'toast-images');
  await mkdir(images);
  for (const [f, b] of Object.entries(PHOTO)) await writeFile(join(images, f), b);
  return { dir, fixture, images };
}

// Run the audit with `live` as the served site and `dir` as main.
async function audit({ dir, fixture, images }, live = dir) {
  const outFile = join(dir, 'gh-output.txt');
  await writeFile(outFile, '');
  const env = {
    ...process.env,
    AUDIT_TOAST_FIXTURE: fixture,
    AUDIT_LIVE_DIR: live,
    AUDIT_IMAGE_DIR: images,
    GITHUB_OUTPUT: outFile,
    GITHUB_STEP_SUMMARY: '',
  };
  let code = 0, stdout = '';
  try {
    ({ stdout } = await run('node', [join(dir, '.github/scripts/toast-audit.mjs')], { env, cwd: dir }));
  } catch (err) {
    code = err.code;
    stdout = err.stdout;
  }
  const raw = await readFile(outFile, 'utf8');
  const out = Object.fromEntries([...raw.matchAll(/^(status|needs_sync|needs_deploy)=(.*)$/gm)].map((m) => [m[1], m[2]]));
  return { code, stdout, out };
}

test('a site the real sync just wrote is clean: no false alarm', async () => {
  const r = await audit(await syncedRepo());
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.out, { status: 'ok', needs_sync: 'false', needs_deploy: 'false' });
  assert.match(r.stdout, /matches Toast/);
  assert.match(r.stdout, /Specials checked: 3/);
});

test('the Dec 18 photo swap is caught, and the fix is a sync', async () => {
  const s = await syncedRepo();
  const a = join(s.dir, 'assets/specials/toast-bombay-sapphire.jpg');
  const b = join(s.dir, 'assets/specials/toast-the-diaspora.jpg');
  await rename(a, a + '.tmp');
  await rename(b, a);
  await rename(a + '.tmp', b);
  const r = await audit(s);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, { status: 'drift', needs_sync: 'true', needs_deploy: 'false' });
  assert.match(r.stdout, /"Bombay Sapphire" photo on the site is not the photo in Toast/);
  assert.match(r.stdout, /"The Diaspora" photo on the site is not the photo in Toast/);
});

test('a site behind main is caught, and the fix is a redeploy', async () => {
  const s = await syncedRepo();
  const live = await realpath(await mkdtemp(join(tmpdir(), 'flytrap-live-')));
  await cp(s.dir, live, { recursive: true });
  const js = await readFile(join(live, 'data.js'), 'utf8');
  await writeFile(join(live, 'data.js'), js.replace('price: "14.5"', 'price: "13.00"'));
  const r = await audit(s, live);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, { status: 'drift', needs_sync: 'false', needs_deploy: 'true' });
  assert.match(r.stdout, /"The Diaspora" price: site \$13\.00, Toast \$14\.50/);
  assert.match(r.stdout, /behind on data\.js/);
});

test('Toast unreachable means "could not audit", not "all clear"', async () => {
  const s = await syncedRepo();
  const r = await audit({ ...s, fixture: join(s.dir, 'missing.json') });
  assert.equal(r.code, 2);
  assert.equal(r.out.status, 'error');
  assert.match(r.stdout, /Could not audit/);
});

// Pure comparisons, one change at a time.
const SITE = {
  data: {
    specials: [{ name: 'Patty Melt Monday', desc: 'Beef patty, rye, swiss.', price: 1200, photo: '' }],
    soup: { available: true, flavor: 'Tomato', cup: 500, bowl: 600 },
    muffin: { flavor: 'Blueberry', price: 99 },
  },
  menu: null,
};
const one = (items, extra = []) => ({
  menus: [{ name: 'M', menuGroups: [{ name: 'Weekly Specials', menuItems: [...items, ...extra] }] }],
});
const noPhotos = async () => null;

test('soup, muffin, missing and extra specials are each named', async () => {
  const exp = expectedFromToast(one(
    [{ name: 'New Special', price: 11, description: 'x' }],
    [{ name: "Soup O' The Day", price: 5, description: 'Chili', outOfStock: true }, { name: 'Mini Muffin', price: 1.25, description: 'Blueberry' }]
  ));
  const d = (await compare(exp, SITE, noPhotos)).map((x) => x.what);
  assert.ok(d.includes('"New Special" is in Toast but not on the site'));
  assert.ok(d.includes('"Patty Melt Monday" is on the site but no longer in Toast'));
  assert.ok(d.includes('soup: site says available, Toast says out'));
  assert.ok(d.includes('soup flavor: site "Tomato", Toast "Chili"'));
  assert.ok(d.includes('muffin price: site $0.99, Toast $1.25'));
});

test('an empty specials group is a note, not drift: the sync keeps last week by design', async () => {
  const exp = expectedFromToast(one([{ name: 'Add on', price: 0 }]));
  const d = await compare(exp, { ...SITE, data: { ...SITE.data, soup: null, muffin: null } }, noPhotos);
  assert.equal(isDrift(d), false);
  assert.match(d[0].what, /keeps showing 1 older one/);
});

test('the served data.js is read, never run', () => {
  const evil = [
    'window.FT_DATA = {',
    '  /* SPECIALS:START */',
    '  specials: [',
    '    { id: "special-1", name: "A \\"quoted\\" dish", desc: "ok", veg: true, photo: "", price: "9.50" },',
    '  ],',
    '  /* SPECIALS:END */',
    '  soupSpecial: { name: "Soup", flavor: "Pea", available: false },',
    '}; globalThis.__ran = true',
  ].join('\n');
  const p = parseDataJs(evil);
  assert.equal(globalThis.__ran, undefined);
  assert.deepEqual(p.specials[0], { name: 'A "quoted" dish', desc: 'ok', price: 950, photo: '' });
  assert.deepEqual(p.soup, { available: false, flavor: 'Pea', cup: null, bowl: null });
});
