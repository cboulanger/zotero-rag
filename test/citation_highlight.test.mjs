import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

// The highlight helpers live inside a class body, so they are extracted by name
// rather than imported. This keeps the test dependency-free and lets it assert the
// real code instead of a copy.
// Fixed path: argv cannot be trusted here, since `node --test a.mjs b.mjs` puts the
// following file name in argv[2].
const dialogPath = new URL('../plugin/src/dialog.js', import.meta.url).pathname;
const src = fs.readFileSync(dialogPath, 'utf8');

/**
 * Slice one method out of the class, counting braces to find its end.
 * @param {string} name - Method name
 * @returns {string} Method source, without the trailing comma
 */
function method(name) {
  const start = src.indexOf('\t' + name + '(');
  assert.ok(start >= 0, `method not found in dialog.js: ${name}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${name}`);
}

const helpers = new Function(
  'return {' + ['normalizeForMatch', 'buildNormalizedIndex', 'matchProbes']
    .map(method).join(',') + '};',
)();

/**
 * Simulate findRangeInPage over a list of "text nodes".
 * @param {string[]} texts - Text node contents, in document order
 * @param {string} needle - Text to look for
 * @returns {{start: number[], end: number[]}|null} Node/offset of both ends
 */
function locate(texts, needle) {
  const { haystack, map } = helpers.buildNormalizedIndex(texts);
  const probe = helpers.normalizeForMatch(needle);
  const at = haystack.indexOf(probe);
  if (at < 0) return null;
  return { start: map[at], end: map[at + probe.length - 1] };
}

test('matches across a line-break hyphen', () => {
  assert.ok(locate(
    ['For a given RNA, multiple alterna-',
      'tive structural conformations can coexist as part of an ensemble.'],
    'For a given RNA, multiple alternative structural conformations can coexist as part of an ensemble.',
  ));
});

test('matches across a stray space inside a word', () => {
  assert.ok(locate(
    ['Synonymous mutations are designed to generate RNA s with polarized ensemble diversity.'],
    'Synonymous mutations are designed to generate RNAs with polarized ensemble diversity.',
  ));
});

test('matches a real snippet containing newlines and a hyphen break', () => {
  assert.ok(locate(
    ['Due to the small number of nucleotides and its hydrophilic nature, RNA is inherently',
      'conformationally promiscuous and can sample many energetically comparable structures.',
      'Therefore, conformational heterogeneity is far more descriptive.'],
    'Due to the small number of nucleotides and its hydrophilic nature, RNA is inherently \nconformationally promiscuous and can sample many energetically compar-\nable structures.\nTherefore, conformational heterogeneity is far more descriptive.',
  ));
});

test('does not match absent text', () => {
  assert.equal(locate(
    ['Probing the dynamic RNA structurome and its functions.'],
    'Synonymous mutations are designed to generate RNAs with polarized ensemble diversity.',
  ), null);
});

test('folds accents on both sides', () => {
  assert.ok(locate(
    ['el número de nucleótidos es pequeño'],
    'el numero de nucleotidos es pequeno',
  ));
});

test('maps the match back to the right node and offset', () => {
  const found = locate(['abc def ', 'ghi jkl'], 'def ghi');
  assert.deepEqual(found.start, [0, 4]);
  assert.deepEqual(found.end, [1, 2]);
});

// Probes must target a sentence, never the whole passage: the passage spans headings
// and captions, and painting it was the reported bug.
const snippet = 'Algorithmic design of RNA structural ensembles using in silico evolution with '
  + 'synonymous mutations Due to the small number of nucleotides and its hydrophilic nature, '
  + 'RNA is inherently conformationally promiscuous. Therefore, conformational heterogeneity '
  + 'is far more descriptive of RNA structure than a single, minimum free energy state (14). '
  + 'Synonymous mutations are designed and introduced to the WT mRNA to generate RNA s with '
  + 'polarized ensemble diversity.';
const lead = 'Therefore, conformational heterogeneity is far more descriptive of RNA '
  + 'structure than a single, minimum free energy state (14).';
const probes = helpers.matchProbes(snippet, lead);

test('the first probe is the sentence the answer quoted', () => {
  assert.equal(probes[0], helpers.normalizeForMatch(lead));
});

test('the whole passage is never a probe', () => {
  assert.ok(!probes.includes(helpers.normalizeForMatch(snippet)));
  assert.ok(!probes.includes(helpers.normalizeForMatch(snippet.split(' ').slice(0, 40).join(' '))));
});

test('probes shorter than 40 characters are dropped', () => {
  assert.ok(probes.every((probe) => probe.length >= 40));
});

test('the sentence with the stray space is reachable as a probe', () => {
  assert.ok(probes.some((probe) => probe.includes('generaternaswithpolarizedensemblediversity')));
});
