'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {draftFromShape, describeDraft} = require('../../lib/manie/draft');
const {testPattern: rawTestPattern} = require('../../lib/manie/gate');
const {siblingCoverage} = require('../../lib/manie/siblings');
const {roleValue} = require('../../lib/manie/_synth');
const {shapeId: rawShapeId, canonicalSkeleton} = require('../../lib/manie/anonymize');
const {startServer, submission} = require('./helpers');

const base = require('../../assets/manie/sms-formats.json');

const testPattern = (def, message) => rawTestPattern(def, message, {timeoutMs: 3000});
const shapeIdOf = skeleton => rawShapeId(canonicalSkeleton(skeleton), 'mtn');

const WITH_OF = 'You have received {N} RWF from {W+} on your mobile money account at {TS}. Message from Sender:{W+},{W}:{W},{W}:{W} of {W}. Your new balance:{N} RWF. Financial Transaction Id: {PH}';
const WITHOUT_OF = WITH_OF.replace(' of {W}', '');
const OVERRIDES = {
    wordsAsLiteral: ['3: acctid', '5: fsp'],
    freeTextSlots: [6],
    freeWordSlots: [4],
    captureMap: {secondParty: 2, accountNumber: 5},
};
const overrides = (extra = {}) => ({...OVERRIDES, captureMap: {...OVERRIDES.captureMap}, ...extra});

const message = ({fsp, acct, period = false}) =>
    `You have received 500 RWF from JOHN DOE on your mobile money account at 2026-11-29 11:39:03. Message from Sender:JOHN DOE,AcctId:${acct},FSP:${fsp}. Your new balance:51767 RWF. Financial Transaction Id: 32263009387${period ? '.' : ''}`;
const BANK_OF = message({fsp: 'Bank of Example', acct: 'XXXXXXXXX367'});
const ONE_WORD = message({fsp: 'ExampleBank', acct: 'XXXXXXXXXX207'});

const check = (draft, name) => draft.gate.checks.find(c => c.name === name);
const gateOpts = {existingPatterns: base.patterns};

describe('optional trailing period', () => {
    it('drafts the same pattern from a skeleton with and without the final period', () => {
        const withPeriod = draftFromShape({skeleton: 'You sent {N} RWF to {W+} at {TS}. Balance: {N} RWF. Id: {PH}.', carrier: 'mtn'}, undefined, {gate: false});
        const without = draftFromShape({skeleton: 'You sent {N} RWF to {W+} at {TS}. Balance: {N} RWF. Id: {PH}', carrier: 'mtn'}, undefined, {gate: false});
        assert.equal(withPeriod.pattern, without.pattern);
        assert.ok(withPeriod.pattern.endsWith('\\.?'), withPeriod.pattern);
        for (const text of ['You sent 500 RWF to JOHN DOE at 2026-11-29 11:39:03. Balance: 100 RWF. Id: 12345678', 'You sent 500 RWF to JOHN DOE at 2026-11-29 11:39:03. Balance: 100 RWF. Id: 12345678.']) {
            const res = testPattern(withPeriod, text);
            assert.equal(res.matched, true, text);
            assert.equal(res.captures[5], '12345678');
        }
    });

    it('keeps a name that ends the message free of the period', () => {
        const draft = draftFromShape({skeleton: 'You sent {N} RWF to {W+}.', carrier: 'mtn'}, undefined, {gate: false});
        for (const text of ['You sent 500 RWF to JOHN DOE.', 'You sent 500 RWF to JOHN DOE', 'You sent 500 RWF to J. DOE.']) {
            const res = testPattern(draft, text);
            assert.equal(res.matched, true, text);
            assert.equal(res.captures[2], text.endsWith('J. DOE.') ? 'J. DOE' : 'JOHN DOE', text);
        }
        const bare = draftFromShape({skeleton: 'You sent {N} RWF to {W+}', carrier: 'mtn'}, undefined, {gate: false});
        assert.doesNotMatch(bare.pattern, /\\\.\?$/, 'a greedy trailing free-text slot takes whatever follows');
    });

    it('still requires the period in the middle of a message', () => {
        const draft = draftFromShape({skeleton: 'You sent {N} RWF. Balance: {N} RWF', carrier: 'mtn'}, undefined, {gate: false});
        assert.equal(testPattern(draft, 'You sent 5 RWF. Balance: 7 RWF').matched, true);
        assert.equal(testPattern(draft, 'You sent 5 RWF Balance: 7 RWF').matched, false);
    });
});

describe('free-text tail (freeTextSlots)', () => {
    it('reads "Bank of X" and "XBank" with one pattern that passes the gate', () => {
        const a = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides(), gateOpts);
        const b = draftFromShape({skeleton: WITHOUT_OF, carrier: 'mtn'}, overrides(), gateOpts);
        assert.equal(a.pattern, b.pattern);
        assert.equal(a.gate.ok, true, JSON.stringify(a.gate.checks.filter(c => !c.ok)));
        assert.equal(b.gate.ok, true, JSON.stringify(b.gate.checks.filter(c => !c.ok)));
        assert.equal(a.sourceShape.synthSkeleton, b.sourceShape.synthSkeleton);
        assert.match(a.pattern, /\{1,60\}\?/, 'the tail is bounded');
        for (const [text, fsp, acct, balance] of [
            [BANK_OF, 'Bank of Example', 'XXXXXXXXX367', 51767],
            [ONE_WORD, 'ExampleBank', 'XXXXXXXXXX207', 51767],
            [message({fsp: 'Bank of Example', acct: 'XXXXXXXXX367', period: true}), 'Bank of Example', 'XXXXXXXXX367', 51767],
        ]) {
            const res = testPattern(a, text);
            assert.equal(res.matched, true, text);
            assert.equal(res.captures[6], fsp);
            assert.equal(res.fields.accountNumber, acct);
            assert.equal(res.fields.amount, 500);
            assert.equal(res.fields.balance, balance);
            assert.equal(res.fields.transactionId, '32263009387');
            assert.equal(res.fields.secondParty, 'JOHN DOE');
            assert.equal(res.fields.timestampRaw, '2026-11-29 11:39:03');
        }
    });

    it('bounds the tail and refuses failure wording inside it', () => {
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides(), {gate: false});
        assert.equal(testPattern(draft, message({fsp: 'a'.repeat(60), acct: 'XXXXXXXXX367'})).matched, true);
        assert.equal(testPattern(draft, message({fsp: 'a'.repeat(61), acct: 'XXXXXXXXX367'})).matched, false);
        assert.equal(testPattern(draft, message({fsp: "Bank of Example couldn't be completed", acct: 'XXXXXXXXX367'})).matched, false);
    });

    it('ignores entries that are not a free {W} slot and says so', () => {
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, {freeTextSlots: [1, 99, 'x']}, {gate: false});
        assert.equal(draft.sourceShape.synthSkeleton, undefined);
        assert.ok(draft.notes.some(n => /freeTextSlots 1 is not a free \{W\} word slot/.test(n)));
        assert.ok(draft.notes.some(n => /freeTextSlots 99 is not a free/.test(n)));
        assert.ok(draft.notes.some(n => /invalid freeTextSlots entry/.test(n)));
        const literal = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, {wordsAsLiteral: ['6: bank'], freeTextSlots: [6]}, {gate: false});
        assert.ok(literal.notes.some(n => /freeTextSlots 6 is not a free/.test(n)));
    });

    it('does not absorb a following word the admin made literal', () => {
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, {wordsAsLiteral: ['7: kigali'], freeTextSlots: [6]}, {gate: false});
        assert.match(draft.sourceShape.synthSkeleton, /\{W\+\} of kigali\./);
    });

    it('maps word numbers and layout back to the numbering of the queued skeleton', () => {
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides(), {gate: false});
        assert.deepEqual(draft.sourceShape.wordNumbers, [1, 2, 4, 6]);
        const words = describeDraft(draft).slots.filter(s => s.wordNo);
        assert.deepEqual(words.map(s => s.wordNo), [1, 2, 4, 6]);
    });
});

describe('masked account values', () => {
    it('plants and accepts masked values for an account mapped to a {W} slot', () => {
        for (const variant of [0, 1]) {
            assert.match(roleValue('accountNumber', 'W', variant), /^X{6,}\d+$/);
            assert.match(roleValue('agentNumber', 'W', variant), /^X{6,}\d+$/);
        }
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides(), gateOpts);
        assert.equal(check(draft, 'self-match').ok, true, check(draft, 'self-match').detail);
        for (const mask of ['XXXX123', 'XXXXXX4567', 'XXXXXXXXXX207', 'XXXXXXXXX367']) {
            const res = testPattern(draft, message({fsp: 'ExampleBank', acct: mask}));
            assert.equal(res.fields.accountNumber, mask);
        }
    });

    it('still refuses an account capture that is neither digits nor a mask', () => {
        const skeleton = 'You received {N} RWF from {W+} at {TS}. Balance: {N} RWF. Id: {PH}';
        const draft = draftFromShape({skeleton, carrier: 'mtn'}, {type: 'receive', captureMap: {accountNumber: 2, secondParty: null}}, gateOpts);
        const self = check(draft, 'self-match');
        assert.equal(self.ok, false);
        assert.match(self.detail, /accountNumber .* wrong shape/);
    });
});

describe('acknowledged free word slots (freeWordSlots)', () => {
    it('blocks an unacknowledged single word, explains how to acknowledge it, and accepts it once acknowledged', () => {
        const blocked = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides({freeWordSlots: undefined}), gateOpts);
        const slotCheck = check(blocked, 'word-slots');
        assert.equal(slotCheck.ok, false);
        assert.match(slotCheck.detail, /word slot 4/);
        assert.match(slotCheck.detail, /freeWordSlots/);
        assert.ok(blocked.notes.some(n => /word slot 4 needs a literal or an acknowledgement.*freeWordSlots/.test(n)), blocked.notes.join('\n'));
        assert.equal(blocked.sourceShape.freeWordSlots, undefined);

        const ok = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides(), gateOpts);
        assert.deepEqual(ok.sourceShape.freeWordSlots, [4]);
        assert.equal(check(ok, 'word-slots').ok, true);
        assert.match(check(ok, 'word-slots').detail, /acknowledged/);
        assert.equal(ok.gate.ok, true, JSON.stringify(ok.gate.checks.filter(c => !c.ok)));
    });

    it('keeps blocking slots that were not acknowledged, under the queued numbering', () => {
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides({wordsAsLiteral: ['3: acctid']}), gateOpts);
        const slotCheck = check(draft, 'word-slots');
        assert.equal(slotCheck.ok, false);
        assert.match(slotCheck.detail, /word slot 5\b/, 'the FSP key is word slot 5 of the queued skeleton');
        assert.doesNotMatch(slotCheck.detail, /word slot 4\b/);
    });

    it('only acknowledges slots that exist and are still a single {W}', () => {
        const draft = draftFromShape({skeleton: WITH_OF, carrier: 'mtn'}, overrides({freeWordSlots: [4, 1, 3, 4, 'x', 0]}), {gate: false});
        assert.deepEqual(draft.sourceShape.freeWordSlots, [4]);
        assert.ok(draft.notes.some(n => /freeWordSlots 1 is not a free \{W\} word slot/.test(n)));
        assert.ok(draft.notes.some(n => /freeWordSlots 3 is not a free/.test(n)));
        assert.ok(draft.notes.some(n => /invalid freeWordSlots entry/.test(n)));
    });
});

describe('sibling coverage (advisory)', () => {
    const draft = () => draftFromShape({skeleton: WITH_OF, carrier: 'mtn', shapeId: 'a1'.repeat(8)}, overrides(), gateOpts);
    const sibling = (shapeId, skeleton, extra = {}) => ({shapeId, carrier: 'mtn', skeleton, count: 2, type: 'receive', ...extra});

    it('reports covered and uncovered queued shapes of the same carrier and type, and skips the rest', () => {
        const other = 'You have received {N} RWF from {W+} through a voucher at {TS}. Your new balance:{N} RWF. Id: {PH}';
        const result = siblingCoverage(draft(), [
            sibling('b'.repeat(16), WITHOUT_OF),
            sibling('c'.repeat(16), `${WITHOUT_OF}.`),
            sibling('d'.repeat(16), other),
            sibling('e'.repeat(16), WITHOUT_OF, {carrier: 'airtel'}),
            sibling('f'.repeat(16), WITHOUT_OF, {type: 'transfer'}),
            sibling('a1'.repeat(8), WITH_OF),
        ]);
        assert.equal(result.checked, 3);
        assert.equal(result.covered, 2);
        assert.equal(result.notCovered, 1);
        assert.equal(result.truncated, false);
        const byId = Object.fromEntries(result.shapes.map(s => [s.shapeId, s]));
        assert.equal(byId['b'.repeat(16)].covered, true);
        assert.equal(byId['b'.repeat(16)].matched, 2);
        assert.equal(byId['b'.repeat(16)].total, 2);
        assert.equal(byId['c'.repeat(16)].covered, true);
        assert.equal(byId['d'.repeat(16)].covered, false);
        assert.equal(byId['d'.repeat(16)].matched, 0);
        assert.deepEqual(Object.keys(byId[('b').repeat(16)]).sort(), ['count', 'covered', 'matched', 'shapeId', 'skeleton', 'total']);
    });

    it('guesses the type of a shape that has no draft and returns null for unusable input', () => {
        const result = siblingCoverage(draft(), [{shapeId: 'b'.repeat(16), carrier: 'mtn', skeleton: WITHOUT_OF, count: 1}]);
        assert.equal(result.checked, 1);
        assert.equal(siblingCoverage(null, []), null);
        assert.equal(siblingCoverage({pattern: 'a'}, []), null);
        assert.equal(siblingCoverage({...draft(), pattern: '(['}, [sibling('b'.repeat(16), WITHOUT_OF)]).error, 'the pattern does not compile');
    });
});

describe('admin routes', () => {
    const WORDS = ['you', 'have', 'received', 'from', 'on', 'your', 'mobile', 'money', 'account', 'at', 'message', 'sender', 'new', 'balance', 'rwf', 'financial', 'transaction', 'id', 'of'];

    async function withDesk(fn) {
        const s = await startServer();
        try {
            const vocab = await s.admin('POST', '/vocab', {add: WORDS});
            assert.equal(vocab.status, 200, vocab.text);
            for (const skeleton of [WITH_OF, WITHOUT_OF]) {
                const sub = await s.submit(submission([{skeleton, carrier: 'mtn', count: 2}]));
                assert.equal(sub.status, 202, sub.text);
            }
            await fn(s, shapeIdOf(WITH_OF), shapeIdOf(WITHOUT_OF));
        } finally {
            await s.close();
        }
    }

    it('accepts the new overrides on redraft and exposes sibling coverage', async () => {
        await withDesk(async (s, withOf, withoutOf) => {
            const res = await s.admin('POST', `/shape/${withOf}/redraft`, {type: 'receive', ...OVERRIDES});
            assert.equal(res.status, 200, res.text);
            assert.equal(res.json.gate.ok, true, JSON.stringify(res.json.gate.checks.filter(c => !c.ok)));
            assert.deepEqual(res.json.draft.sourceShape.freeWordSlots, [4]);
            assert.ok(res.json.draft.sourceShape.synthSkeleton.includes('fsp:{W+}'));
            const sib = res.json.siblings;
            assert.equal(sib.checked, 1);
            assert.equal(sib.shapes[0].shapeId, withoutOf);
            assert.equal(sib.shapes[0].covered, true);

            const plain = await s.admin('POST', `/shape/${withOf}/redraft`, {type: 'receive'});
            assert.equal(plain.status, 200, plain.text);
            assert.equal(plain.json.siblings.shapes[0].covered, false, 'the unedited draft does not read the sibling');
        });
    });

    it('rejects malformed freeTextSlots and freeWordSlots', async () => {
        await withDesk(async (s, withOf) => {
            for (const body of [{freeTextSlots: 'x'}, {freeWordSlots: [0]}, {freeWordSlots: ['4']}, {freeTextSlots: [1.5]}, {freeWordSlots: new Array(25).fill(1)}]) {
                const res = await s.admin('POST', `/shape/${withOf}/redraft`, body);
                assert.equal(res.status, 400, JSON.stringify(body));
            }
        })
    });

    it('adds sibling coverage to a live test only when asked with a shapeId, and the approved draft keeps the acknowledgement', async () => {
        await withDesk(async (s, withOf, withoutOf) => {
            const redraft = await s.admin('POST', `/shape/${withOf}/redraft`, {type: 'receive', ...OVERRIDES});
            const {draft} = redraft.json;
            const spec = {pattern: draft.pattern, flags: draft.flags, captureMap: draft.captureMap, timestamp: draft.timestamp};

            const plain = await s.admin('POST', '/test', {...spec, message: BANK_OF});
            assert.equal(plain.status, 200, plain.text);
            assert.equal(plain.json.matched, true);
            assert.equal(plain.json.siblings, undefined);

            const live = await s.admin('POST', '/test', {...spec, message: ONE_WORD, shapeId: withOf, type: 'receive'});
            assert.equal(live.status, 200, live.text);
            assert.equal(live.json.matched, true);
            assert.equal(live.json.fields.amount, 500);
            assert.equal(live.json.siblings.covered, 1);
            assert.equal(live.json.siblings.shapes[0].shapeId, withoutOf);

            const unknown = await s.admin('POST', '/test', {...spec, message: ONE_WORD, shapeId: '0'.repeat(16)});
            assert.equal(unknown.status, 200, unknown.text);
            assert.equal(unknown.json.siblings, undefined);
            assert.equal((await s.admin('POST', '/test', {...spec, message: ONE_WORD, shapeId: 'nope'})).status, 400);
            assert.equal((await s.admin('POST', '/test', {...spec, message: ONE_WORD, type: 'nope'})).status, 400);

            const approve = await s.admin('POST', `/shape/${withOf}/approve`, {draft});
            assert.equal(approve.status, 200, approve.text);
            const served = (await s.request('GET', '/manie/sms-formats')).json;
            assert.ok(served.patterns.some(p => p.id === approve.json.id && p.pattern === draft.pattern));
        });
    });
});
