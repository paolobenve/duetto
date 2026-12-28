import { anotherInside, interfaceHolds, letGo, nowInside, takeCharge } from '../inCharge';

describe('which interface is in charge', () => {
  const older = {};
  const newer = {};
  afterEach(() => { letGo(older); letGo(newer); });

  it('an older one torn down does not speak for the newer', () => {
    takeCharge(older);
    takeCharge(newer);
    expect(letGo(older)).toBe(false);
    expect(interfaceHolds()).toBe(true);
    expect(letGo(newer)).toBe(true);
    expect(interfaceHolds()).toBe(false);
  });

  it('nor when the older took it again after the newer', () => {
    takeCharge(older);
    takeCharge(newer);
    takeCharge(older); // its permissions answered late
    letGo(older);
    expect(interfaceHolds()).toBe(true);
  });

  it('one alone, remade: said twice, let go once', () => {
    takeCharge(older);
    takeCharge(older);
    expect(letGo(older)).toBe(true);
    expect(interfaceHolds()).toBe(false);
  });

  it('letting go twice, or never having held, takes nothing from the other', () => {
    takeCharge(newer);
    letGo(older);
    letGo(older);
    expect(interfaceHolds()).toBe(true);
  });
});

describe('who is in the channel', () => {
  const older = {};
  const newer = {};
  afterEach(() => { nowInside(older, false); nowInside(newer, false); });

  it('the older one going leaves the audio to the newer', () => {
    nowInside(older, true);
    nowInside(newer, true);
    expect(anotherInside(older)).toBe(true);
    nowInside(older, false);
    expect(anotherInside(older)).toBe(true);
    expect(anotherInside(newer)).toBe(false);
  });

  it('alone, or with the other one not in the channel, it takes it down', () => {
    nowInside(older, true);
    expect(anotherInside(older)).toBe(false);
    nowInside(newer, true);
    nowInside(newer, false);
    expect(anotherInside(older)).toBe(false);
  });
});
