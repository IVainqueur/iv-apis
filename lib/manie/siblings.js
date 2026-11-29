'use strict';

const {tokenizeSkeleton, normalizeTokens, guessTypeOfSkeleton} = require('./_fields');
const {synthesizeTokens} = require('./_synth');
const {createSandbox} = require('./gate');

const MAX_SIBLINGS = 50;
const VARIANTS = [0, 1];
const EXEC_TIMEOUT_MS = 100;

function tokensOf(skeleton) {
    const parsed = tokenizeSkeleton(skeleton);
    return parsed.ok ? normalizeTokens(parsed.tokens) : null;
}

function splitPeriod(tokens) {
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'punct' && last.text === '.') return {body: tokens.slice(0, -1), period: last};
    return {body: tokens, period: null};
}

function sameToken(a, b) {
    if (a.type !== b.type) return false;
    if (a.type === 'space') return true;
    if (a.type === 'ph') return a.kind === b.kind;
    return a.text.toLowerCase() === b.text.toLowerCase();
}

function literalRun(tokens, from) {
    let end = from;
    while (end < tokens.length && (tokens[end].type === 'word' || tokens[end].type === 'space')) end++;
    while (end > from && tokens[end - 1].type === 'space') end--;
    return tokens.slice(from, end);
}

// A queued shape still has unknown words where the draft already has literal text ("acctid", "fsp")
// and, after a free-text edit, one capture where the shape has "Bank of Kigali" or "EquityBank".
// Walking both token lists together puts the draft's literal words into the sibling and
// stretches a free-text slot of the draft over whatever the sibling has up to the next fixed token,
// so the sibling is tested as the message it describes and not as invented names. The walk stops
// at the first place the two texts really differ; the rest of the sibling is left as it is.
function adaptToDraft(sibling, draft) {
    const out = [];
    let i = 0;
    let j = 0;
    while (j < sibling.length) {
        const s = sibling[j];
        const d = draft[i];
        if (!d) break;
        if (d.type === 'ph' && d.kind === 'W+') {
            const anchor = draft[i + 1];
            if (!anchor) {
                out.push({type: 'ph', kind: 'W+', ordinal: j});
                j = sibling.length;
                i++;
                break;
            }
            if (anchor.type === 'ph') break;
            let k = j + 1;
            while (k < sibling.length && !(sameToken(sibling[k], anchor) && (!draft[i + 2] || draft[i + 2].type === 'ph' || !sibling[k + 1] || sibling[k + 1].type === 'ph' || sameToken(sibling[k + 1], draft[i + 2])))) k++;
            if (k >= sibling.length) break;
            out.push({type: 'ph', kind: 'W+', ordinal: j});
            j = k;
            i++;
        } else if (d.type === 'ph' && s.type === 'ph') {
            out.push(s);
            i++;
            j++;
        } else if (d.type === 'word' && s.type === 'ph' && s.kind === 'W+') {
            const run = literalRun(draft, i);
            out.push(...run);
            i += run.length;
            j++;
        } else if (d.type === 'word' && s.type === 'ph' && s.kind === 'W') {
            out.push(d);
            i++;
            j++;
        } else if (sameToken(s, d)) {
            out.push(s);
            i++;
            j++;
        } else {
            break;
        }
    }
    return out.concat(sibling.slice(j));
}

function messagesOf(skeletonTokens, draftTokens) {
    const sib = splitPeriod(skeletonTokens);
    const base = splitPeriod(draftTokens);
    const adapted = adaptToDraft(sib.body, base.body);
    const tokens = sib.period ? adapted.concat(sib.period) : adapted;
    return VARIANTS.map(variant => synthesizeTokens(tokens, {variant}).message);
}

function typeOf(candidate) {
    if (typeof candidate.type === 'string' && candidate.type) return candidate.type;
    const guess = guessTypeOfSkeleton(candidate.skeleton);
    return guess ? guess.type : null;
}

// ADVISORY, never part of the gate: which other queued shapes of the same carrier and type the
// draft pattern also reads, judged on the messages their skeletons describe. A shape that is not
// covered is not an error: it may well be a different message that needs its own pattern.
function siblingCoverage(draft, candidates) {
    if (!draft || typeof draft.pattern !== 'string' || !Array.isArray(candidates)) return null;
    const shape = draft.sourceShape || {};
    const draftSkeleton = shape.synthSkeleton || shape.skeleton;
    const draftTokens = draftSkeleton ? tokensOf(draftSkeleton) : null;
    if (!draftTokens) return null;
    const flags = typeof draft.flags === 'string' ? draft.flags.replace(/[^imsu]/g, '') : '';
    let sandbox;
    try {
        sandbox = createSandbox(draft.pattern, flags);
    } catch (error) {
        return {checked: 0, covered: 0, notCovered: 0, truncated: false, shapes: [], error: 'the pattern does not compile'};
    }
    const eligible = candidates.filter(c => c && typeof c.skeleton === 'string' && c.shapeId !== shape.shapeId
        && String(c.carrier || '').toLowerCase() === draft.carrier && typeOf(c) === draft.type);
    const shapes = [];
    for (const candidate of eligible.slice(0, MAX_SIBLINGS)) {
        const tokens = tokensOf(candidate.synthSkeleton || candidate.skeleton);
        if (!tokens) continue;
        const messages = messagesOf(tokens, draftTokens);
        let matched = 0;
        let timedOut = false;
        for (const message of messages) {
            const run = sandbox.exec(message, EXEC_TIMEOUT_MS);
            if (run.timedOut) timedOut = true;
            else if (run.matched) matched += 1;
        }
        const entry = {
            shapeId: candidate.shapeId,
            skeleton: candidate.skeleton,
            count: Number(candidate.count) || 0,
            covered: matched === messages.length,
            matched,
            total: messages.length,
        };
        if (timedOut) entry.timedOut = true;
        shapes.push(entry);
    }
    const covered = shapes.filter(s => s.covered).length;
    return {checked: shapes.length, covered, notCovered: shapes.length - covered, truncated: eligible.length > MAX_SIBLINGS, shapes};
}

module.exports = {siblingCoverage, adaptToDraft, MAX_SIBLINGS};
