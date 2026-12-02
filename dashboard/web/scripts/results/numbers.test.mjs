// Number parsing in the two conventions of the published documents.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCsv } from './lib/csv.mjs';
import { agrees, parseEstimate, parseFraction, parseInterval, parseMachineNumber, parseNumber, parseQuantity, parseSlashList } from './lib/numbers.mjs';

test('English convention: decimal point and thousands comma', () => {
  assert.equal(parseNumber('0.443', 'en'), 0.443);
  assert.equal(parseNumber('60,447,785', 'en'), 60447785);
  assert.equal(parseNumber('1,302', 'en'), 1302);
  assert.equal(parseNumber('−3,841', 'en'), -3841);
  assert.equal(parseNumber('+1.31', 'en'), 1.31);
  assert.equal(parseNumber('**18**', 'en'), 18);
  assert.throws(() => parseNumber('0,443', 'en'), /not a number in the 'en' convention/);
  assert.throws(() => parseNumber('12 345', 'en'), /not a number/);
});

test('Spanish convention: decimal comma, space thousands and U+2212', () => {
  assert.equal(parseNumber('0,941', 'es'), 0.941);
  assert.equal(parseNumber('32 590', 'es'), 32590);
  assert.equal(parseNumber('−1 175,4', 'es'), -1175.4);
  assert.equal(parseNumber('-34 683', 'es'), -34683);
  assert.equal(parseNumber('3 647', 'es'), 3647); // no-break space
  assert.equal(parseNumber('3 647', 'es'), 3647); // narrow no-break space
  assert.equal(parseNumber('3 647', 'es'), 3647); // thin space
  assert.equal(parseNumber('+6,0', 'es'), 6);
  assert.equal(parseNumber('-0', 'es'), -0);
  assert.throws(() => parseNumber('0.941', 'es'), /not a number in the 'es' convention/);
  assert.throws(() => parseNumber('1,234,567', 'es'), /not a number/);
  assert.throws(() => parseNumber('sí', 'es'), /not a number/);
});

test('powers of ten written with superscripts', () => {
  assert.equal(parseNumber('10⁻⁴', 'es'), 1e-4);
  assert.ok(Math.abs(parseNumber('4,6·10⁸', 'es') - 4.6e8) < 1e-3);
  assert.ok(Math.abs(parseNumber('2.9·10⁸', 'en') - 2.9e8) < 1e-3);
});

test('quantities with qualifier and unit: pb and bp are the same unit', () => {
  assert.deepEqual(parseQuantity('4,6 pb', 'es'), { value: 4.6, unit: 'bp', qualifier: null });
  assert.deepEqual(parseQuantity('−123 bp', 'es'), { value: -123, unit: 'bp', qualifier: null });
  assert.deepEqual(parseQuantity('2,2 bp', 'es'), { value: 2.2, unit: 'bp', qualifier: null });
  assert.deepEqual(parseQuantity('75 %', 'es'), { value: 75, unit: 'percent', qualifier: null });
  assert.deepEqual(parseQuantity('< 10⁻⁴', 'es'), { value: 1e-4, unit: null, qualifier: 'lt' });
  assert.deepEqual(parseQuantity('≈ 390 ms', 'en'), { value: 390, unit: 'ms', qualifier: 'approx' });
  assert.deepEqual(parseQuantity('< 0,001', 'es'), { value: 0.001, unit: null, qualifier: 'lt' });
  assert.deepEqual(parseQuantity('1,0', 'es'), { value: 1, unit: null, qualifier: null });
});

test('intervals: "[a; b]" in Spanish and "[a, b]" in English', () => {
  assert.deepEqual(parseInterval('[0,931; 0,963]', 'es'), [0.931, 0.963]);
  assert.deepEqual(parseInterval('[−2 420; −1 852]', 'es'), [-2420, -1852]);
  assert.deepEqual(parseInterval('[0.428, 0.455]', 'en'), [0.428, 0.455]);
  assert.deepEqual(parseInterval('[752, 2,255]', 'en'), [752, 2255]);
  assert.deepEqual(parseInterval('[27,450, 30,000]', 'en'), [27450, 30000]);
  assert.throws(() => parseInterval('0,931; 0,963', 'es'), /not a interval/);
  assert.throws(() => parseInterval('[0,963; 0,931]', 'es'), /out of order/);
  assert.throws(() => parseInterval('[0.428; 0.455]', 'en'), /not a/);
});

test('estimates, fractions and slash lists', () => {
  assert.deepEqual(parseEstimate('0,941 [0,931; 0,963]', 'es'), { value: 0.941, ci95: [0.931, 0.963] });
  assert.deepEqual(parseEstimate('−16,4 [−20,5; −12,3]', 'es'), { value: -16.4, ci95: [-20.5, -12.3] });
  assert.deepEqual(parseEstimate('0.443 [0.428, 0.455]', 'en'), { value: 0.443, ci95: [0.428, 0.455] });
  assert.deepEqual(parseEstimate('915.9', 'en'), { value: 915.9, ci95: null });
  assert.deepEqual(parseFraction('79/83'), { count: 79, total: 83 });
  assert.throws(() => parseFraction('79 of 83'), /not a fraction/);
  assert.deepEqual(parseSlashList('1,1 / 2,3', 'es'), [1.1, 2.3]);
  assert.deepEqual(parseSlashList('−0,8 / 2,3', 'es'), [-0.8, 2.3]);
  assert.deepEqual(parseSlashList('1.19 / 6.5 / 13.5', 'en'), [1.19, 6.5, 13.5]);
});

test('machine numbers of CSV and JSON sources', () => {
  assert.equal(parseMachineNumber('-43.6598'), -43.6598);
  assert.equal(parseMachineNumber('1.06581e-14'), 1.06581e-14);
  assert.equal(parseMachineNumber('+1.31'), 1.31);
  assert.equal(parseMachineNumber(''), null);
  assert.throws(() => parseMachineNumber('1,5'), /not a machine number/);
  assert.throws(() => parseMachineNumber('NaN'), /not a machine number/);
});

test('a published rounded figure agrees with its exact value at its own precision', () => {
  assert.ok(agrees(0.941, 0.9411764705882353, 3));
  assert.ok(agrees(-123, -123.22986102304355, 0));
  assert.ok(!agrees(0.951, 0.9411764705882353, 3));
  assert.ok(agrees(32590, 32589.7, 0));
});

test('CSV: comments, exact header, kinds of cell', () => {
  const text = '# a comment\nname,value,opt\nA,1.5,\nB,-2,3\n';
  const { rows, comments } = parseCsv(text, 'x.csv', { name: 'string', value: 'number', opt: 'number?' });
  assert.deepEqual(rows, [{ name: 'A', value: 1.5, opt: null }, { name: 'B', value: -2, opt: 3 }]);
  assert.deepEqual(comments, ['a comment']);
  assert.throws(() => parseCsv(text, 'x.csv', { name: 'string', valor: 'number', opt: 'number?' }), /x\.csv: the table changed shape: expected columns \[name, valor, opt\] and found \[name, value, opt\]/);
  assert.throws(() => parseCsv('name,value\nA\n', 'x.csv', { name: 'string', value: 'number' }), /x\.csv:2: row with 1 cells, expected 2/);
  assert.throws(() => parseCsv('name,value\nA,\n', 'x.csv', { name: 'string', value: 'number' }), /column 'value': empty cell/);
  assert.throws(() => parseCsv('name,value\nA,1.5\n', 'x.csv', { name: 'string', value: 'int' }), /not an integer/);
});
