'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {CAPTURE_ROLES, HINT_ROLES} = require('../../lib/manie/_shared');
const {keywordConflicts, tokenizeSkeleton, normalizeTokens, assignRoles} = require('../../lib/manie/_fields');
const {draftFromShape} = require('../../lib/manie/draft');
const {testPattern, runGate} = require('../../lib/manie/gate');
const {normalizePattern} = require('../../lib/manie/formats');
const {roleValue} = require('../../lib/manie/_synth');

const SKEL = 'TransactionId: {PH} Your payment of {N} RWF to {W+} at {W+} with token and ET Id: SUCCESSFUL at {TS}.Fee: {N} RWF, {W} Fee: {N} RWF for {W} and {W}. Balance {N} RWF.';
const LITERALS = ['Additional', 'SMS', 'USSD'];
const MSG = 'TransactionId: 32245106026 Your payment of 20000 RWF to SHOP NAME LTD at BANK NAME with token and ET Id:  SUCCESSFUL at 2026-11-28T16:09:02.999+02:00.Fee: 0 RWF, Additional Fee: 20 RWF for SMS and USSD. Balance 116807 RWF.';

const auto = () => draftFromShape({skeleton: SKEL, carrier: 'mtn'}, {wordsAsLiteral: LITERALS});
const confirmed = (extra = {}) => {
    const g = auto().captureMap.secondParty;
    return draftFromShape({skeleton: SKEL, carrier: 'mtn'}, {wordsAsLiteral: LITERALS, captureMap: {secondParty: g, ...extra}});
};
const check = (result, name) => (result.gate || result).checks.find(c => c.name === name);
const stamp = d => ({...d, status: 'active', createdAt: '2026-11-28T00:00:00.000Z', updatedAt: '2026-11-28T00:00:00.000Z'});

test('extraFee is a capture role right after fee and is not a device hint role', () => {
    assert.equal(CAPTURE_ROLES[CAPTURE_ROLES.indexOf('fee') + 1], 'extraFee');
    assert.equal(HINT_ROLES.includes('extraFee'), false);
});

test('two fee keywords suggest fee on the last group and extraFee on the first', () => {
    const d = auto();
    assert.ok(d.captureMap.extraFee < d.captureMap.fee);
    assert.ok(d.notes.some(n => /^extraFee: first fee keyword/.test(n)));
    assert.ok(d.notes.some(n => /^fee: last fee keyword/.test(n)));
});

test('a single fee keyword keeps the plain fee and suggests no extraFee', () => {
    const d = draftFromShape({skeleton: 'You sent {N} RWF to {W+} ({PH}) on {TS}. Charge: {N} RWF. Balance: {N} RWF.', carrier: 'mtn'});
    assert.ok(d.captureMap.fee);
    assert.equal(d.captureMap.extraFee, undefined);
});

test('the draft passes all 14 gate checks and simulate sums the fee', () => {
    const d = confirmed();
    assert.equal(d.gate.checks.length, 14);
    assert.equal(d.gate.ok, true, JSON.stringify(d.gate.checks.filter(c => !c.ok)));
    const res = testPattern(d, MSG);
    assert.equal(res.matched, true);
    assert.equal(res.fields.fee, 20);
    assert.equal(res.captures[d.captureMap.extraFee], '0');
    assert.equal(res.captures[d.captureMap.fee], '20');
    assert.equal(res.fields.extraFee, undefined);
    assert.equal(testPattern(d, MSG.replace('Fee: 0 RWF', 'Fee: 5 RWF')).fields.fee, 25);
});

test('overrides set, move and clear extraFee', () => {
    const base = auto().captureMap;
    const cleared = draftFromShape({skeleton: SKEL, carrier: 'mtn'}, {wordsAsLiteral: LITERALS, captureMap: {extraFee: null}});
    assert.equal(cleared.captureMap.extraFee, undefined);
    assert.equal(cleared.captureMap.fee, base.fee);
    assert.ok(cleared.notes.includes('extraFee capture removed by admin'));
    const swapped = draftFromShape({skeleton: SKEL, carrier: 'mtn'}, {wordsAsLiteral: LITERALS, captureMap: {fee: base.extraFee, extraFee: base.fee}});
    assert.equal(swapped.captureMap.fee, base.extraFee);
    assert.equal(swapped.captureMap.extraFee, base.fee);
});

test('capture-map rejects extraFee out of range or sharing a group', () => {
    const d = confirmed();
    const run = extraFee => check(runGate({...d, captureMap: {...d.captureMap, extraFee}}), 'capture-map');
    assert.equal(run(d.captureMap.extraFee).ok, true);
    assert.equal(run(0).ok, false);
    assert.equal(run(99).ok, false);
    assert.equal(run(1.5).ok, false);
    const shared = run(d.captureMap.fee);
    assert.equal(shared.ok, false);
    assert.match(shared.detail, /used by both/);
});

test('role-keywords accepts extraFee on a fee slot and flags it on a balance slot', () => {
    const d = confirmed();
    assert.equal(check(d, 'role-keywords').ok, true);
    const swapped = check(runGate({...d, captureMap: {...d.captureMap, extraFee: d.captureMap.balance, balance: d.captureMap.extraFee}}), 'role-keywords');
    assert.equal(swapped.ok, false);
    assert.match(swapped.detail, /mapped to extraFee but the words before it say balance/);
    const conflicts = keywordConflicts(d.sourceShape.synthSkeleton, {...d.captureMap, extraFee: d.captureMap.balance, balance: d.captureMap.extraFee});
    assert.ok(conflicts.some(c => c.assigned === 'extraFee' && c.expected === 'balance'));
    assert.deepEqual(keywordConflicts(d.sourceShape.synthSkeleton, d.captureMap), []);
});

test('self-match plants distinct values for extraFee', () => {
    assert.notEqual(roleValue('extraFee', 'N', 0), roleValue('fee', 'N', 0));
    assert.notEqual(roleValue('extraFee', 'N', 1), roleValue('fee', 'N', 1));
    assert.notEqual(roleValue('extraFee', 'PH', 0), roleValue('fee', 'PH', 0));
});

test('served-config validation keeps extraFee, and a fee-only config still validates', () => {
    const d = confirmed();
    const withExtra = normalizePattern(stamp(d));
    assert.equal(withExtra.ok, true);
    assert.equal(withExtra.pattern.captureMap.extraFee, d.captureMap.extraFee);
    const feeOnly = confirmed({extraFee: null});
    assert.equal(feeOnly.gate.ok, true);
    assert.equal(normalizePattern(stamp(feeOnly)).ok, true);
    assert.equal(testPattern(feeOnly, MSG).fields.fee, 20);
    const dup = normalizePattern(stamp({...d, captureMap: {...d.captureMap, extraFee: d.captureMap.fee}}));
    assert.equal(dup.ok, false);
});

test('the schema and the admin page know the extraFee role', () => {
    const schema = fs.readFileSync(path.join(__dirname, '../../assets/manie/sms-formats.schema.jsonc'), 'utf8');
    assert.match(schema, /"extraFee":\s*\{\s*"type": "integer"/);
    const html = fs.readFileSync(path.join(__dirname, '../../assets/manie/admin.html'), 'utf8');
    const script = html.match(/<script>([\s\S]*?)<\/script>/g).pop().replace(/^<script>|<\/script>$/g, '');
    const ctx = vm.createContext({});
    vm.runInContext(script.slice(script.indexOf('/* PURE-BEGIN'), script.indexOf('/* PURE-END */')), ctx);
    assert.ok(ctx.ROLES.some(r => r.key === 'extraFee' && r.label === 'Extra fee'));
    assert.equal(ctx.ROLES.findIndex(r => r.key === 'extraFee'), ctx.ROLES.findIndex(r => r.key === 'fee') + 1);
    assert.match(ctx.ROLE_HELP.extraFee, /Added to Fee/);
    assert.match(script, /var ROLE_ORDER = \[[^\]]*'fee', 'extraFee'/);
    assert.match(script, /ROLE_OPTIONAL = \{[^}]*extraFee: 1/);
    assert.equal(ctx.feeSlotCount(ctx.slotTokens(SKEL)), 2);
    assert.equal(ctx.feeSlotCount(ctx.slotTokens('Sent {N} RWF to {W+}. Fee: {N} RWF. Balance {N} RWF.')), 1);
    assert.equal(ctx.extraFeeRelevant(ctx.slotTokens('Sent {N} RWF. Fee: {N} RWF.'), {}), false);
    assert.equal(ctx.extraFeeRelevant(ctx.slotTokens('Sent {N} RWF. Fee: {N} RWF.'), {extraFee: 3}), true);
    assert.equal(ctx.extraFeeRelevant(ctx.slotTokens(SKEL), {}), true);
    const targets = ctx.findMentions('extraFee=3 is shared', ctx.slotTokens(SKEL));
    assert.ok(targets.some(t => t.target && t.target.role === 'extraFee'));
});
