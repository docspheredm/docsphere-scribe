// Laterality rules for coding, and a check of what comes back.
// The check compares the stated side with the code's own description and modifier. It cannot
// tell whether the code number itself matches that description — the doctor still verifies.

export const LATERALITY_RULES = `

LATERALITY RULES (apply to every ICD-10-CM code, CPT code and any letter or note):
- Right and left must come from what the doctor actually said or what the supplied documents state. Never guess, default to a side, or infer it from the usual presentation. Take care when translating words for right and left from other languages, and do not confuse "right" meaning "correct" with a side.
- If the side is not stated, or the sources contradict each other, use the unspecified-side code and set "side" to "unspecified".
- ICD-10-CM encodes the side in a specific character, and its position differs between categories (for example M17.11 is the right knee and M17.12 the left; M25.561 right knee pain and M25.562 left). Check that the code number, its description and "side" all agree. The description must be the official one for that code.
- Give every ICD-10 and CPT code these two extra fields: "side": one of "right", "left", "bilateral", "unspecified", "not_applicable"; "side_evidence": the few words that state the side, or "".
- For CPT codes, also give "modifier": "RT", "LT" or "50" when that modifier applies to the procedure and the side is stated, otherwise "". Do not add a modifier to evaluation and management codes or to codes that are inherently bilateral.`;

const SIDES = ['right', 'left', 'bilateral', 'unspecified', 'not_applicable'];
const MODIFIER_SIDE = { RT: 'right', LT: 'left', 50: 'bilateral' };

const sidesNamed = (text) => {
  // "Left ventricular failure" names a heart chamber, not a side of the patient
  const t = String(text || '').toLowerCase().replace(/\b(left|right)[- ](ventric|atri|heart)\w*/g, '');
  return ['right', 'left', 'bilateral'].filter((s) => new RegExp(`\\b${s}\\b`).test(t));
};

export function checkLaterality(codes, otherCodes = []) {
  const stated = new Set([...codes, ...otherCodes].map((c) => c?.side).filter((s) => s === 'right' || s === 'left'));

  return codes.map((c) => {
    const side = SIDES.includes(c?.side) ? c.side : '';
    const modifier = Object.hasOwn(MODIFIER_SIDE, c?.modifier) ? String(c.modifier) : '';
    const named = sidesNamed(c?.description);
    const sided = side === 'right' || side === 'left' || side === 'bilateral';
    let warning = '';

    if (named.length && !named.includes(side)) warning = 'The description names a side that does not match what was recorded. Check this code.';
    else if (modifier && MODIFIER_SIDE[modifier] !== side) warning = 'The modifier does not match the side. Check this code.';
    else if (sided && !String(c?.side_evidence || '').trim()) warning = 'No wording was found that states this side. Confirm it.';
    else if (side === 'unspecified') warning = 'Side not stated or unclear. Confirm before submitting.';
    else if (sided && side !== 'bilateral' && stated.size > 1) warning = 'Both right and left appear in these codes. Confirm each one.';

    return { code: String(c?.code || ''), description: String(c?.description || ''), side, sideEvidence: String(c?.side_evidence || ''), modifier, warning };
  });
}
