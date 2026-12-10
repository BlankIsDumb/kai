import { expect, test } from 'vitest';
import { complete, completionWindow } from '../src/tui/complete.js';

test('completion ranks prefixes, substrings and earliest subsequences with stable ties', () => {
  const names = ['aXaAb', 'zABab', 'abB', 'AbA', 'aXXb', 'BA'];
  expect(complete(names, 'aB', name => name)).toEqual([
    { entry: 'abB', positions: [0, 1] }, { entry: 'AbA', positions: [0, 1] },
    { entry: 'aXaAb', positions: [3, 4] }, { entry: 'zABab', positions: [1, 2] },
    { entry: 'aXXb', positions: [0, 3] },
  ]);
  expect(complete(['👩‍💻Alpha'], 'aLp', name => name)[0]?.positions).toEqual([1, 2, 3]);
  expect(complete(names, '', name => name).map(match => match.entry)).toEqual(names);
});

test('short popups remove indicators then the rule before reducing the visible entries', () => {
  expect(completionWindow(20, 10, 11)).toEqual({ start: 3, count: 8, rule: true, above: true, below: true });
  expect(completionWindow(20, 10, 9)).toEqual({ start: 3, count: 8, rule: true, above: false, below: false });
  expect(completionWindow(20, 10, 8)).toEqual({ start: 3, count: 8, rule: false, above: false, below: false });
  expect(completionWindow(20, 10, 1)).toEqual({ start: 10, count: 1, rule: false, above: false, below: false });
});
