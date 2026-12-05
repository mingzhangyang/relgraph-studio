import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  buildCharset,
  buildWebTiers,
  charsetText,
  FACES,
  TEXT_SOURCES,
  unicodeRange,
  WEB_TIERS,
} from '../scripts/subset-fonts.mjs';
import { FONT_STACKS } from '../packages/render/src/backends/canvas2d.ts';
import { FILM_FONT_FACES, FILM_FONT_FAMILIES } from '../packages/render/src/fonts.ts';

const fontsDir = new URL('../packages/render/fonts/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('fonts.json', fontsDir), 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const faceKey = ({ name, family, weight, file }) => `${name ?? family}|${weight}|${file}`;

test('the renderer, the subset script and the font manifest list the same faces', () => {
  const rendered = FILM_FONT_FACES.map(faceKey);
  assert.deepEqual(FACES.map(faceKey), rendered);
  assert.deepEqual(manifest.faces.map(faceKey), rendered);
  for (const face of FILM_FONT_FACES) assert.equal(face.name, FILM_FONT_FAMILIES[face.family]);
  assert.deepEqual(
    new Set(FILM_FONT_FACES.map((face) => face.family)),
    new Set(Object.keys(FILM_FONT_FAMILIES)),
    'every family has a face',
  );
});

test('every font stack leads with its vendored family', () => {
  for (const [family, stack] of Object.entries(FONT_STACKS))
    assert.ok(stack.startsWith(`"${FILM_FONT_FAMILIES[family]}", `), `${family}: ${stack}`);
});

test('vendored font files match the manifest and carry the OFL', async () => {
  for (const face of manifest.faces) {
    const bytes = await readFile(new URL(face.file, fontsDir));
    assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', `${face.file} is WOFF2`);
    assert.equal(bytes.length, face.bytes, face.file);
    assert.equal(sha256(bytes), face.sha256, face.file);
  }
  const license = await readFile(new URL('LICENSE', fontsDir), 'utf8');
  assert.match(license, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.equal(manifest.license, 'OFL-1.1');
  assert.match(manifest.source.commit, /^[0-9a-f]{40}$/);
});

test('the subset charset covers the examples and renderer text and is current', async () => {
  const chars = await buildCharset();
  const text = await readFile(new URL('charset.txt', fontsDir), 'utf8');
  // A failure here means new text entered an example, a style sheet or the
  // renderer copy: regenerate the fonts with scripts/subset-fonts.mjs.
  assert.equal(text, charsetText(chars));
  assert.equal(manifest.charset.sha256, sha256(text));
  assert.equal(manifest.charset.characters, chars.length);
  const covered = new Set(chars);
  for (const ch of '红楼梦贾宝玉林黛玉薛宝钗王熙凤激酶磷酸化岑皎祜稹綦羲颀…·→—：，。0123456789AZaz')
    assert.ok(covered.has(ch), ch);
  // GB 2312 is 6,763 hanzi (3,755 level 1 and 3,008 level 2); with Latin,
  // punctuation and example text the subset stays well under the full fonts'
  // 30k+ characters.
  const hanzi = chars.filter((ch) => /\p{Script=Han}/u.test(ch)).length;
  assert.ok(hanzi >= 6763 && hanzi < 7500, `${hanzi} hanzi`);
});

const webDir = new URL('../demo/fonts/', import.meta.url);
const webManifest = JSON.parse(await readFile(new URL('fonts.json', webDir), 'utf8'));

/** Code points of a CSS unicode-range value. */
function rangeCodePoints(value) {
  const out = [];
  for (const part of value.split(',')) {
    const [first, last = first] = part.trim().slice(2).split('-');
    for (let cp = parseInt(first, 16); cp <= parseInt(last, 16); cp += 1) out.push(cp);
  }
  return out;
}

test('the workspace serves every vendored face in three disjoint unicode-range tiers', async () => {
  // A failure here means the vendored fonts changed: regenerate the tiers with
  // `scripts/subset-fonts.mjs --web`. New interface text needs no regeneration:
  // every character is in some tier, and a stale core tier only costs size.
  const studioCss = await readFile(new URL('../demo/studio.css', import.meta.url), 'utf8');
  assert.match(studioCss, /@import url\("\.\/film-fonts\.css"\);/);
  assert.doesNotMatch(studioCss, /@font-face/);
  const css = await readFile(new URL('../demo/film-fonts.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => ({
    family: /font-family:\s*"([^"]+)"/.exec(body)?.[1],
    weight: Number(/font-weight:\s*(\d+)/.exec(body)?.[1]),
    file: /url\("\.\/fonts\/([^"]+)"\)/.exec(body)?.[1],
    display: /font-display:\s*(\w+)/.exec(body)?.[1],
    range: /unicode-range:\s*([^;]+);/.exec(body)?.[1] ?? '',
  }));
  const expected = FILM_FONT_FACES.flatMap((face) =>
    WEB_TIERS.map(
      (tier) =>
        `${face.name}|${face.weight}|${face.file.replace('.subset.woff2', `.${tier}.woff2`)}`,
    ),
  );
  assert.deepEqual(
    rules.map(({ family, weight, file }) => `${family}|${weight}|${file}`),
    expected,
  );
  for (const rule of rules) assert.equal(rule.display, 'block', rule.file);

  // Every face splits the vendored charset into the same disjoint tiers.
  const charset = (await readFile(new URL('charset.txt', fontsDir), 'utf8'))
    .replaceAll('\n', '')
    .split('')
    .map((ch) => ch.codePointAt(0));
  const tierRanges = rules.slice(0, WEB_TIERS.length).map((rule) => rule.range);
  const all = tierRanges.flatMap(rangeCodePoints);
  assert.equal(new Set(all).size, all.length, 'tiers overlap');
  assert.deepEqual(
    [...all].sort((a, b) => a - b),
    [...new Set(charset)].sort((a, b) => a - b),
  );
  for (let i = 0; i < rules.length; i += 1)
    assert.equal(rules[i].range, tierRanges[i % WEB_TIERS.length], rules[i].file);

  // Every tier file is the one generated, cut from the current vendored face.
  assert.deepEqual(
    webManifest.files.map((f) => f.file),
    rules.map((rule) => rule.file),
  );
  for (const file of webManifest.files) {
    const bytes = await readFile(new URL(file.file, webDir));
    assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', file.file);
    assert.equal(bytes.length, file.bytes, file.file);
    assert.equal(sha256(bytes), file.sha256, file.file);
    const source = manifest.faces.find((face) => face.file === file.from.file);
    assert.equal(file.from.sha256, source?.sha256, file.file);
  }
  const license = await readFile(new URL('LICENSE', webDir), 'utf8');
  assert.match(license, /SIL OPEN FONT LICENSE Version 1\.1/);
});

test('the web font tiers follow the tier rules', async () => {
  const tiers = await buildWebTiers(await buildCharset());
  // Everything outside the Han script is in the core tier, and the common tier
  // is GB 2312 level 1 only.
  for (const tier of ['common', 'rare'])
    for (const ch of tiers[tier]) assert.ok(/\p{Script=Han}/u.test(ch), `${tier}: ${ch}`);
  for (const ch of '红楼梦贾宝玉激酶') assert.ok(tiers.core.includes(ch), ch);
  assert.match(unicodeRange(['a', 'b', 'c', 'e']), /^U\+61-63, U\+65$/);
});

test('coverage.txt lists the glyphs every face has and covers the examples', async () => {
  const text = await readFile(new URL('coverage.txt', fontsDir), 'utf8');
  assert.equal(manifest.coverage.sha256, sha256(text));
  const coverage = new Set(text.replaceAll('\n', ''));
  assert.equal(coverage.size, manifest.coverage.characters);
  // A few requested punctuation marks do not exist in Noto CJK.
  for (const ch of '‣‽⁄') assert.ok(!coverage.has(ch), ch);
  // Everything the shipped examples, style sheets and renderer copy use is drawn.
  const used = new Set();
  for (const path of TEXT_SOURCES)
    for (const ch of await readFile(new URL(`../${path}`, import.meta.url), 'utf8'))
      if (ch.codePointAt(0) >= 0x20 && ch !== '\x7f') used.add(ch);
  assert.deepEqual(
    [...used].filter((ch) => !coverage.has(ch)),
    [],
  );
});
