const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const HTML = fs.readFileSync(path.join(__dirname, '../../assets/manie/admin.html'), 'utf8')
const SCRIPT = HTML.match(/<script>([\s\S]*?)<\/script>/g).pop().replace(/^<script>|<\/script>$/g, '')

const plainOf = x => JSON.parse(JSON.stringify(x))

function loadPure() {
    const a = SCRIPT.indexOf('/* PURE-BEGIN')
    const b = SCRIPT.indexOf('/* PURE-END */')
    assert.ok(a > 0 && b > a, 'pure markers present')
    const ctx = vm.createContext({})
    vm.runInContext(SCRIPT.slice(a, b), ctx)
    return ctx
}

const SKEL = 'you have received {N} rwf from {W+} on your mobile money account at {TS}. message from sender:{W+},{W}:{W},{W}:{W} of {W}. your new balance:{N} rwf. financial transaction id: {PH}'

describe('admin.html inline script', () => {
    it('is syntactically valid', () => {
        new vm.Script(SCRIPT, { filename: 'admin-inline.js' })
    })
})

describe('admin UI: slot numbering', () => {
    const P = loadPure()

    it('numbers slots over N/PH/W/W+ and word slots over W/W+ only', () => {
        const toks = P.slotTokens(SKEL).filter(t => !t.lit)
        const summary = plainOf(toks.map(t => `${t.kind}:${t.slot || '-'}:${t.wordNo || '-'}`))
        assert.deepEqual(summary, [
            'N:1:-', 'W+:2:1', 'TS:-:-', 'W+:3:2', 'W:4:3', 'W:5:4', 'W:6:5', 'W:7:6', 'W:8:7', 'N:9:-', 'PH:10:-',
        ])
    })

    it('findWSlots gives one entry per literal box with both ordinals and a context window', () => {
        const slots = P.findWSlots(SKEL)
        assert.equal(slots.length, 7)
        assert.deepEqual(plainOf(slots.map(s => s.wordNo)), [1, 2, 3, 4, 5, 6, 7])
        assert.deepEqual(plainOf(slots.map(s => s.slot)), [2, 3, 4, 5, 6, 7, 8])
        const third = slots[2]
        const before = third.ctx.before.map(x => x.lit ? x.text : x.text)
        assert.ok(before.includes('{W+}'), 'neighbouring chip shown before the slot')
        assert.ok(third.ctx.after.some(x => !x.lit && x.text === '{W}'), 'neighbouring chip shown after the slot')
    })

    it('resolves slot mentions in both numberings to the same control', () => {
        const toks = P.slotTokens(SKEL)
        assert.deepEqual(JSON.parse(JSON.stringify(P.resolveTarget({ kind: 'word', wordNo: 3 }, toks))), { kind: 'word', wordNo: 3 })
        assert.deepEqual(JSON.parse(JSON.stringify(P.resolveTarget({ kind: 'slot', slotNo: 4 }, toks))), { kind: 'word', wordNo: 3 })
        assert.deepEqual(JSON.parse(JSON.stringify(P.resolveTarget({ kind: 'slot', slotNo: 1 }, toks))), { kind: 'chip', slot: 1 })
        assert.equal(P.resolveTarget({ kind: 'word', wordNo: 99 }, toks), null)
    })
})

describe('admin UI: gate mentions', () => {
    const P = loadPure()
    const toks = P.slotTokens(SKEL)
    const plain = segs => JSON.parse(JSON.stringify(segs))

    it('turns "word slot N" into jump targets', () => {
        const segs = plain(P.findMentions('word slot 3, word slot 4: a single unknown word', toks))
        const targets = segs.filter(s => s.target).map(s => s.target)
        assert.deepEqual(targets, [{ kind: 'word', wordNo: 3 }, { kind: 'word', wordNo: 4 }])
        assert.equal(segs.map(s => s.text).join(''), 'word slot 3, word slot 4: a single unknown word')
    })

    it('turns role names into role targets and ignores plain prose', () => {
        const segs = plain(P.findMentions('secondParty is the free-text slot 3, which follows no preposition; the amount is fine', toks))
        const targets = segs.filter(s => s.target).map(s => s.target)
        assert.deepEqual(targets, [{ kind: 'role', role: 'secondParty' }, { kind: 'word', wordNo: 2 }])
    })

    it('links amount/fee/balance only when they read as a role', () => {
        const a = plain(P.findMentions('balance capture is required (the app would otherwise store a balance of 0)', toks)).filter(s => s.target)
        assert.deepEqual(a.map(s => s.target.role), ['balance'])
    })

    it('drops mentions of slots the skeleton does not have', () => {
        const segs = plain(P.findMentions('slot 40 is odd', toks))
        assert.equal(segs.filter(s => s.target).length, 0)
    })
})

describe('admin UI: deep links', () => {
    const P = loadPure()
    const plain = x => JSON.parse(JSON.stringify(x))

    it('parses the main routes', () => {
        assert.deepEqual(plain(P.parseHash('')), { demo: false, view: 'queue', shape: '', filter: { carrier: 'all', gate: 'all', q: '' }, known: true })
        assert.equal(P.parseHash('#/live').view, 'live')
        assert.equal(P.parseHash('#/vocabulary').view, 'vocab')
        assert.equal(P.parseHash('#/vocab').view, 'vocab')
        assert.equal(P.parseHash('#/queue/abcdef0123456789').shape, 'abcdef0123456789')
    })

    it('parses filters and ignores unknown values', () => {
        const r = P.parseHash('#/queue?carrier=mtn&gate=fail&q=sender%20x')
        assert.deepEqual(plain(r.filter), { carrier: 'mtn', gate: 'fail', q: 'sender x' })
        const bad = P.parseHash('#/queue?carrier=zain&gate=maybe&q=' + 'a'.repeat(200))
        assert.equal(bad.filter.carrier, 'all')
        assert.equal(bad.filter.gate, 'all')
        assert.equal(bad.filter.q.length, 80)
    })

    it('flags unknown paths and survives malformed escapes', () => {
        assert.equal(P.parseHash('#/nope').known, false)
        assert.equal(P.parseHash('#/queue?q=%E0%A4%A').filter.q, '%E0%A4%A')
    })

    it('round-trips through serializeHash', () => {
        const routes = [
            { view: 'queue', shape: '', filter: { carrier: 'all', gate: 'all', q: '' } },
            { view: 'queue', shape: 'abcdef0123456789', filter: { carrier: 'airtel', gate: 'pass', q: 'from & to' } },
            { view: 'live' },
            { view: 'vocab' },
        ]
        for (const route of routes) {
            const hash = P.serializeHash(route, false)
            const back = P.parseHash(hash)
            assert.equal(back.view, route.view)
            assert.equal(back.shape, route.shape || '')
            if (route.view === 'queue') assert.deepEqual(plain(back.filter), route.filter)
        }
        assert.equal(P.serializeHash({ view: 'queue', shape: '', filter: { carrier: 'mtn', gate: 'fail', q: 'sender' } }, false), '#/queue?carrier=mtn&gate=fail&q=sender')
        assert.equal(P.serializeHash({ view: 'live' }, false), '#/live')
    })

    it('keeps the #demo bookmark working and prefixes demo routes', () => {
        assert.equal(P.parseHash('#demo').demo, true)
        assert.equal(P.parseHash('#demo/queue/abcd1234').demo, true)
        assert.equal(P.parseHash('#demo/queue/abcd1234').shape, 'abcd1234')
        assert.equal(P.parseHash('#/queue').demo, false)
        assert.equal(P.serializeHash({ view: 'queue', shape: 'abcd1234', filter: {} }, true), '#demo/queue/abcd1234')
    })

    it('resolves full ids, unique short ids, ambiguous and missing ones', () => {
        const items = [{ id: 'aaaa1111bbbb2222' }, { id: 'aaaa1111cccc3333' }, { id: 'dddd4444eeee5555' }]
        assert.deepEqual(plain(P.resolveShapeId(items, 'dddd4444eeee5555')), { status: 'ok', id: 'dddd4444eeee5555' })
        assert.deepEqual(plain(P.resolveShapeId(items, 'dddd4444')), { status: 'ok', id: 'dddd4444eeee5555' })
        assert.equal(P.resolveShapeId(items, 'aaaa1111').status, 'ambiguous')
        assert.equal(P.resolveShapeId(items, 'ffff').status, 'missing')
        assert.equal(P.resolveShapeId(items, 'ab').status, 'missing')
        assert.equal(P.resolveShapeId(items, '../etc').status, 'missing')
    })
})

describe('admin UI: edit persistence', () => {
    const P = loadPure()
    const plain = x => JSON.parse(JSON.stringify(x))
    const base = () => ({ type: 'receive', id: 'auto-mtn-receive-1', captureMap: { amount: 1, balance: 3 }, tsParser: 'iso8601', tsGroup: 2, literal: [] })

    it('stores nothing when nothing differs from the server draft', () => {
        assert.equal(P.serializeEdits(base(), base(), 1000), null)
    })

    it('stores only the skeleton-level differences', () => {
        const edit = base()
        edit.type = 'transfer'
        edit.captureMap = { amount: 1, balance: 3, secondParty: 4 }
        edit.literal = []
        edit.literal[1] = 'Mobile Money'
        const json = P.serializeEdits(edit, base(), 1000)
        const d = JSON.parse(json)
        assert.deepEqual(Object.keys(d).sort(), ['literal', 'roles', 't', 'type', 'v'])
        assert.deepEqual(d.roles, { secondParty: 4 })
        assert.deepEqual(d.literal, ['', 'Mobile Money'], 'holes in the literal list are stored as empty strings')
        assert.equal(d.id, undefined)
    })

    it('round-trips: serialize, parse, apply gives the edited state', () => {
        const edit = base()
        edit.id = 'my-pattern'
        edit.captureMap = { amount: 1, secondParty: 4 }
        edit.tsParser = ''
        edit.tsGroup = ''
        edit.literal = ['QR', '']
        const saved = P.parseSavedEdits(P.serializeEdits(edit, base(), 5000), 2, 6000)
        const fresh = base()
        const touched = { type: false, id: false, ts: false, roles: {} }
        P.applySavedEdits(fresh, touched, saved, 2)
        assert.equal(fresh.id, 'my-pattern')
        assert.deepEqual(plain(fresh.captureMap), { amount: 1, secondParty: 4 })
        assert.equal(fresh.tsParser, '')
        assert.equal(fresh.literal[0], 'QR')
        assert.equal(touched.id, true)
        assert.equal(touched.ts, true)
        assert.deepEqual(plain(touched.roles), { balance: true, secondParty: true })
        assert.equal(touched.type, false)
    })

    it('rejects tampered, expired and out-of-range payloads', () => {
        const ok = { v: 1, t: 1000, type: 'receive' }
        assert.ok(P.parseSavedEdits(JSON.stringify(ok), 0, 2000))
        assert.equal(P.parseSavedEdits('not json', 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, v: 2 }), 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify(ok), 0, 1000 + 15 * 86400e3), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, type: 'steal' }), 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, id: 'Bad Id!' }), 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, roles: { bogus: 1 } }), 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, roles: { amount: 500 } }), 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, ts: { parser: 'eval', group: 1 } }), 0, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, literal: ['a', 'b', 'c'] }), 2, 2000), null)
        assert.equal(P.parseSavedEdits(JSON.stringify({ ...ok, literal: ['<b>x</b>'] }), 2, 2000), null)
    })

    it('prunes the index by age and count, newest first', () => {
        const now = 100 * 86400e3
        const idx = { a: now - 1000, b: now - 2000, c: now - 3000, old: now - 20 * 86400e3 }
        const out = P.pruneDraftIndex(idx, now, 2, 14 * 86400e3)
        assert.deepEqual(Object.keys(out.idx).sort(), ['a', 'b'])
        assert.deepEqual(plainOf(out.drop).sort(), ['c', 'old'])
    })
})

describe('admin UI: stale-response guard', () => {
    const P = loadPure()

    it('only the newest token is current, so out-of-order responses are dropped', () => {
        const g = P.makeSeq()
        const first = g.next()
        const second = g.next()
        const applied = []
        // the second request answers first, then the slower first one arrives
        for (const token of [second, first]) if (g.isCurrent(token)) applied.push(token)
        assert.deepEqual(applied, [second])
        assert.equal(g.isCurrent(first), false)
    })

    it('invalidating (a newer edit) drops an in-flight response', () => {
        const g = P.makeSeq()
        const inflight = g.next()
        g.next()
        assert.equal(g.isCurrent(inflight), false)
    })
})

describe('admin UI: free-text tail and variable slots (pure helpers)', () => {
    const P = loadPure()
    const plain = x => JSON.parse(JSON.stringify(x))
    const toks = () => P.slotTokens(SKEL)
    const blank = () => ({ type: 'receive', id: 'x-id-1', captureMap: {}, tsParser: '', tsGroup: '', literal: [], freeText: [], freeWord: [] })

    it('a free-text slot absorbs each following "<connector> {W}" and reports it', () => {
        const e = blank()
        P.setSlotMode(e, 6, 'free')
        const ab = plain(P.freeTextAbsorbed(toks(), e))
        assert.deepEqual(ab.by, { 6: [{ wordNo: 7, connector: 'of' }] })
        assert.deepEqual(ab.set, { 7: 6 })
    })

    it('does not absorb a neighbour that has its own literal or its own free-text choice', () => {
        const withLit = blank()
        withLit.literal[6] = 'Kigali'
        P.setSlotMode(withLit, 6, 'free')
        assert.deepEqual(plain(P.freeTextAbsorbed(toks(), withLit).by), { 6: [] })
        const both = blank()
        P.setSlotMode(both, 6, 'free')
        P.setSlotMode(both, 7, 'free')
        assert.deepEqual(plain(P.freeTextAbsorbed(toks(), both).set), {})
    })

    it('a W+ slot or a slot that is not followed by a connector is never merged', () => {
        const e = blank()
        e.freeText = [1, 3]
        const ab = plain(P.freeTextAbsorbed(toks(), e))
        assert.deepEqual(ab.by, { 3: [] }, 'word slot 1 is {W+}, word slot 3 has ":" after it')
        assert.deepEqual(ab.set, {})
    })

    it('choosing a mode clears the literal and the other mode for that slot', () => {
        const e = blank()
        e.literal[3] = 'QR'
        P.setSlotMode(e, 4, 'variable')
        assert.equal(e.literal[3], '')
        assert.deepEqual(plain(e.freeWord), [4])
        P.setSlotMode(e, 4, 'free')
        assert.deepEqual(plain({ t: e.freeText, w: e.freeWord }), { t: [4], w: [] })
        assert.equal(P.slotModeOf(e, 4), 'free')
        P.setSlotMode(e, 4, '')
        assert.equal(P.slotModeOf(e, 4), '')
    })

    it('normalizeFree drops {W+} slots, duplicates and slots that carry a literal', () => {
        const e = blank()
        e.freeText = [1, 3, 4]
        e.freeWord = [3, 5, 6]
        e.literal[5] = 'x'
        P.normalizeFree(e, P.findWSlots(SKEL))
        assert.deepEqual(plain({ t: e.freeText, w: e.freeWord }), { t: [3, 4], w: [5] })
    })

    it('persists free-text and variable choices and drops them again when they match the server draft', () => {
        const base = blank()
        const edit = blank()
        P.setSlotMode(edit, 4, 'variable')
        P.setSlotMode(edit, 6, 'free')
        const saved = P.parseSavedEdits(P.serializeEdits(edit, base, 5000), 7, 6000)
        assert.deepEqual(plain({ t: saved.freeText, w: saved.freeWord }), { t: [6], w: [4] })
        const fresh = blank()
        P.applySavedEdits(fresh, { type: false, id: false, ts: false, roles: {} }, saved, 7)
        assert.deepEqual(plain({ t: fresh.freeText, w: fresh.freeWord }), { t: [6], w: [4] })
        assert.equal(P.serializeEdits(fresh, edit, 7000), null)
        assert.equal(P.serializeEdits(blank(), blank(), 7000), null)
        const noLists = { type: 'receive', id: 'x-id-1', captureMap: {}, tsParser: '', tsGroup: '', literal: [] }
        assert.equal(P.serializeEdits(noLists, noLists, 1), null, 'edits from before these lists existed still compare')
    })

    it('rejects tampered free-text or variable lists', () => {
        const ok = { v: 1, t: 1000, type: 'receive' }
        const parse = x => P.parseSavedEdits(JSON.stringify({ ...ok, ...x }), 7, 2000)
        assert.ok(parse({ freeText: [6], freeWord: [] }))
        assert.equal(parse({ freeText: [8] }), null)
        assert.equal(parse({ freeText: [0] }), null)
        assert.equal(parse({ freeWord: [2, 2] }), null)
        assert.equal(parse({ freeWord: 'all' }), null)
        assert.equal(parse({ freeWord: ['2'] }), null)
    })

    it('normSiblings keeps only well-formed shapes, uncovered first, and tolerates a missing object', () => {
        assert.equal(P.normSiblings(undefined), null)
        const out = plain(P.normSiblings({
            checked: 3, covered: 1, notCovered: 2, truncated: true,
            shapes: [
                { shapeId: 'aaaa1111bbbb2222', skeleton: 's1', count: 5, covered: true, matched: 2, total: 2 },
                { shapeId: '../bad', skeleton: 'x', covered: true },
                { shapeId: 'cccc3333dddd4444', skeleton: 's2', count: 9, covered: false, matched: 0, total: 2, timedOut: true },
            ],
        }))
        assert.deepEqual(out.shapes.map(x => x.id), ['cccc3333dddd4444', 'aaaa1111bbbb2222'])
        assert.equal(out.truncated, true)
        assert.equal(out.shapes[0].timedOut, true)
        assert.equal(P.normSiblings({ error: 'the pattern does not compile' }).error, 'the pattern does not compile')
    })

    it('recognises an optional final period in both pattern endings', () => {
        assert.equal(P.endsWithOptionalPeriod('a(\\d+)\\.?'), true)
        assert.equal(P.endsWithOptionalPeriod('a(x+?)(?=\\.?\\s*$)\\.?'), true)
        assert.equal(P.endsWithOptionalPeriod('a(x+?)(?=\\.?\\s*$)'), true)
        assert.equal(P.endsWithOptionalPeriod('a(\\d+)\\.'), false)
        assert.equal(P.endsWithOptionalPeriod(''), false)
    })
})

/* ---------- boot the whole page against a tiny DOM stub (demo mode, no server) ---------- */
class StubNode {}
class StubText extends StubNode {
    constructor(t) { super(); this.nodeType = 3; this.data = String(t); this.parentNode = null }
    get textContent() { return this.data }
    set textContent(v) { this.data = String(v) }
    cloneNode() { return new StubText(this.data) }
}
function makeDom(initialHash) {
    const listeners = new Map()
    const timers = new Set()
    class El extends StubNode {
        constructor(tag) {
            super()
            this.nodeType = 1
            this.tagName = String(tag).toUpperCase()
            this.attrs = {}
            this.childNodes = []
            this.parentNode = null
            this._cls = new Set()
            this._l = {}
            this.style = { setProperty(k, v) { this[k] = v } }
            this.dataset = {}
            this.hidden = false
            this.value = ''
            this.disabled = false
            this.scrollTop = 0
            const self = this
            this.classList = {
                add(...c) { c.forEach(x => self._cls.add(x)) },
                remove(...c) { c.forEach(x => self._cls.delete(x)) },
                toggle(c, f) { const on = f === undefined ? !self._cls.has(c) : !!f; if (on) self._cls.add(c); else self._cls.delete(c); return on },
                contains(c) { return self._cls.has(c) },
            }
        }
        get className() { return [...this._cls].join(' ') }
        set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)) }
        get tabIndex() { return this.attrs.tabindex !== undefined ? Number(this.attrs.tabindex) : /^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(this.tagName) ? 0 : -1 }
        get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === document.documentElement }
        get children() { return this.childNodes.filter(c => c.nodeType === 1) }
        get firstChild() { return this.childNodes[0] || null }
        get lastChild() { return this.childNodes[this.childNodes.length - 1] || null }
        get offsetWidth() { return 120 }
        get offsetHeight() { return 40 }
        get textContent() { return this.childNodes.map(c => c.textContent).join('') }
        set textContent(v) { this.replaceChildren(); if (v !== '') this.appendChild(new StubText(v)) }
        setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = v }
        getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k] }
        removeAttribute(k) { delete this.attrs[k] }
        hasAttribute(k) { return this.attrs[k] !== undefined }
        get id() { return this.attrs.id || '' }
        set id(v) { this.attrs.id = v }
        detach(n) { if (n.parentNode) n.parentNode.childNodes.splice(n.parentNode.childNodes.indexOf(n), 1); n.parentNode = null }
        appendChild(n) {
            if (n.nodeType === 11) { [...n.childNodes].forEach(c => this.appendChild(c)); return n }
            this.detach(n)
            n.parentNode = this
            this.childNodes.push(n)
            return n
        }
        replaceChildren(...nodes) { this.childNodes.slice().forEach(c => { c.parentNode = null }); this.childNodes = []; nodes.forEach(n => this.appendChild(n)) }
        remove() { this.detach(this) }
        replaceWith(n) { const p = this.parentNode; const i = p.childNodes.indexOf(this); this.detach(this); p.childNodes.splice(i, 0, n); n.parentNode = p }
        contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false }
        matches(sel) {
            return sel.split(',').some(part => {
                part = part.trim()
                const re = /^([a-zA-Z0-9]+)?((?:\.[\w-]+|\[[^\]]+\])*)$/.exec(part)
                if (!re) return false
                if (re[1] && re[1].toUpperCase() !== this.tagName) return false
                const bits = re[2].match(/\.[\w-]+|\[[^\]]+\]/g) || []
                return bits.every(b => {
                    if (b[0] === '.') return this._cls.has(b.slice(1))
                    const m = /^\[([\w-]+)(?:(\^?)="([^"]*)")?\]$/.exec(b)
                    if (!m) return false
                    if (m[3] === undefined) return this.attrs[m[1]] !== undefined
                    const have = this.attrs[m[1]]
                    return have !== undefined && (m[2] ? have.indexOf(m[3]) === 0 : have === m[3])
                })
            })
        }
        closest(sel) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(sel)) return n; return null }
        querySelectorAll(sel) { const out = []; const walk = n => n.childNodes.forEach(c => { if (c.nodeType === 1) { if (c.matches(sel)) out.push(c); walk(c) } }); walk(this); return out }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
        cloneNode(deep) {
            const c = new El(this.tagName)
            Object.assign(c.attrs, this.attrs)
            c._cls = new Set(this._cls)
            if (deep) this.childNodes.forEach(k => c.appendChild(k.cloneNode(true)))
            return c
        }
        addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn) }
        removeEventListener() {}
        getBoundingClientRect() { return { left: 10, right: 30, top: 10, bottom: 30, width: 20, height: 20 } }
        scrollIntoView() {}
        focus() { document.activeElement = this; this.fire('focus', {}, false) }
        blur() { if (document.activeElement === this) document.activeElement = document.body; this.fire('blur', {}, false) }
        select() {}
        setSelectionRange() {}
        fire(type, extra, bubble = true) {
            const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }
            for (let n = this; n; n = bubble ? n.parentNode : null) {
                ev.currentTarget = n
                ;(n._l && n._l[type] || []).slice().forEach(fn => fn.call(n, ev))
            }
        }
    }
    class Frag extends El { constructor() { super('#fragment'); this.nodeType = 11 } }
    const html = new El('html')
    const body = new El('body')
    html.appendChild(body)
    const document = {
        documentElement: html, body, activeElement: body, visibilityState: 'visible',
        createElement: t => new El(t),
        createElementNS: (ns, t) => new El(t),
        createTextNode: t => new StubText(t),
        createDocumentFragment: () => new Frag(),
        getElementById: id => body.querySelector(`[id="${id}"]`),
        contains: n => html.contains(n),
        addEventListener(t, fn) { (listeners.get(`d:${t}`) || listeners.set(`d:${t}`, []).get(`d:${t}`)).push(fn) },
        execCommand: () => false,
    }
    const root = new El('div')
    root.attrs.id = 'root'
    body.appendChild(root)
    document.getElementById = id => (id === 'root' ? root : body.querySelector(`[id="${id}"]`))
    const store = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), _m: m } }
    const sandbox = {
        document, Node: StubNode, console, performance, Promise, JSON, Math, Date, Object, Array, RegExp, Error, Number, String, Boolean, isFinite, isNaN, parseInt, encodeURIComponent, decodeURIComponent, Set, Map, Symbol,
        setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.add(t); return t },
        clearTimeout, setInterval: () => 0, clearInterval: () => {},
        navigator: {}, innerWidth: 1280, innerHeight: 800,
        localStorage: store(), sessionStorage: store(),
        fetch: () => Promise.reject(new Error('no network in tests')),
        AbortController: class { constructor() { this.signal = {} } abort() {} },
    }
    sandbox.window = sandbox
    let hash = initialHash
    const winListeners = {}
    sandbox.addEventListener = (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn) }
    sandbox.location = {
        get hash() { return hash },
        set hash(v) {
            const next = v.charAt(0) === '#' ? v : '#' + v
            if (next === hash) return
            hash = next
            setTimeout(() => (winListeners.hashchange || []).forEach(fn => fn({})), 0)
        },
        get href() { return 'https://desk.test/manie/admin' + hash },
        pathname: '/manie/admin',
        search: '',
    }
    sandbox.history = { replaceState(_s, _t, url) { hash = url.slice(url.indexOf('#')) } }
    return { sandbox, document, root, body, winListeners, getHash: () => hash, setHash: v => { sandbox.location.hash = v }, listeners, timers, El }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, label, ms = 4000) {
    const end = Date.now() + ms
    for (;;) {
        const v = fn()
        if (v) return v
        if (Date.now() > end) throw new Error('timed out waiting for ' + label)
        await sleep(25)
    }
}

async function bootDesk(hash) {
    const dom = makeDom(hash)
    const ctx = vm.createContext(dom.sandbox)
    vm.runInContext(SCRIPT, ctx, { filename: 'admin-inline.js' })
    const form = dom.root.querySelector('form')
    assert.ok(form, 'unlock form rendered')
    dom.root.querySelector('input').value = 'demo-token'
    form.fire('submit', {}, false)
    await until(() => dom.root.querySelector('.qpane'), 'app shell')
    return dom
}
const rows = dom => dom.root.querySelectorAll('.row')
const detailLoaded = dom => dom.root.querySelector('.dwrap')

describe('admin UI: page boots and deep-links (DOM stub, demo data)', () => {
    it('applies carrier/gate/text filters from the address and canonicalises it', async () => {
        const dom = await bootDesk('#demo/queue?carrier=mtn&q=payment')
        await until(() => rows(dom).length > 0, 'queue rows')
        const badges = rows(dom).map(r => r.querySelector('.badge').textContent)
        assert.ok(badges.length > 0 && badges.every(b => b === 'mtn'), 'only mtn rows: ' + badges)
        assert.equal(dom.getHash(), '#demo/queue?carrier=mtn&q=payment')
        const pressed = dom.root.querySelectorAll('.pill').filter(p => p.getAttribute('aria-pressed') === 'true').map(p => p.textContent)
        assert.ok(pressed.includes('MTN'))
    })

    it('opens a shape from the address, writes it back, and answers back/forward', async () => {
        const dom = await bootDesk('#demo/queue')
        await until(() => rows(dom).length > 1, 'queue rows')
        const second = rows(dom)[1]
        const id = second.getAttribute('data-id')
        dom.root.querySelector('.qlist').fire('click', { target: second })
        await until(() => detailLoaded(dom), 'detail')
        assert.equal(dom.getHash(), '#demo/queue/' + id)
        dom.setHash('#demo/queue')
        await until(() => !detailLoaded(dom), 'detail closed by navigating back')
        dom.setHash('#demo/queue/' + id)
        await until(() => detailLoaded(dom), 'detail reopened by navigating forward')
    })

    it('resolves a short shape id and shows a friendly not-found state for a bad one', async () => {
        const dom = await bootDesk('#demo/queue')
        await until(() => rows(dom).length > 0, 'queue rows')
        const id = rows(dom)[0].getAttribute('data-id')
        dom.setHash('#demo/queue/' + id.slice(0, 6))
        await until(() => detailLoaded(dom), 'detail via short id')
        assert.equal(dom.getHash(), '#demo/queue/' + id, 'short id canonicalised')
        dom.setHash('#demo/queue/ffffffffffffffff')
        await until(() => dom.root.querySelector('.notfound'), 'not-found state')
        assert.match(dom.root.querySelector('.notfound').textContent, /not in the queue/)
        assert.equal(dom.getHash(), '#demo/queue/ffffffffffffffff', 'link kept so it can be shared or retried')
    })

    it('restores the live view and the vocabulary view from the address', async () => {
        const live = await bootDesk('#demo/live')
        assert.equal(live.root.querySelector('.nav').querySelector('[aria-current="page"]').textContent.indexOf('Live'), 0)
        const vocab = await bootDesk('#demo/vocabulary')
        assert.equal(vocab.root.querySelector('.nav').querySelector('[aria-current="page"]').textContent.indexOf('Vocabulary'), 0)
    })
})

describe('admin UI: opened shape (DOM stub, demo data)', () => {
    async function openWithWordSlot() {
        const dom = await bootDesk('#demo/queue')
        await until(() => rows(dom).length > 0, 'queue rows')
        const row = rows(dom).find(r => /via/.test(r.textContent) && r.textContent.includes('{W}'))
        assert.ok(row, 'a demo shape with a {W} slot exists')
        dom.root.querySelector('.qlist').fire('click', { target: row })
        await until(() => dom.root.querySelector('.lit-row'), 'literal boxes')
        return { dom, id: row.getAttribute('data-id') }
    }

    it('shows one numbering: chips and literal boxes share the word number', async () => {
        const { dom } = await openWithWordSlot()
        const chip = dom.root.querySelector('.slip-text').querySelector('[data-wordno="1"]')
        assert.ok(chip, 'skeleton chip carries the word number')
        assert.match(chip.textContent, /w1/)
        const box = dom.root.querySelector('input[aria-label^="Literal text for word slot 1"]')
        assert.ok(box, 'box labelled with the same word number')
        assert.match(box.getAttribute('aria-label'), /skeleton slot \d+/)
        assert.ok(box.getAttribute('aria-describedby'), 'box has an accessible description')
        const desc = dom.body.querySelector(`[id="${box.getAttribute('aria-describedby').split(' ')[0]}"]`) || dom.root.querySelector(`[id="${box.getAttribute('aria-describedby').split(' ')[0]}"]`)
        assert.ok(desc && desc.textContent.length > 10, 'description text exists in the DOM')
    })

    it('hover/focus on a box lights the matching chip, and a chip click focuses the box', async () => {
        const { dom } = await openWithWordSlot()
        const box = dom.root.querySelector('input[aria-label^="Literal text for word slot 1"]')
        const chip = dom.root.querySelector('.slip-text').querySelector('[data-wordno="1"]')
        box.fire('focus', {}, false)
        assert.ok(chip.classList.contains('hl'))
        box.fire('blur', {}, false)
        assert.ok(!chip.classList.contains('hl'))
        chip.fire('click', {}, false)
        assert.equal(dom.document.activeElement, box)
    })

    it('every capture-role select and the timestamp selects have an accessible description', async () => {
        const { dom } = await openWithWordSlot()
        const selects = dom.root.querySelectorAll('select').filter(s => /capture group|Timestamp/.test(s.getAttribute('aria-label') || ''))
        assert.ok(selects.length >= 9, 'role + timestamp selects found: ' + selects.length)
        for (const s of selects) assert.ok(s.getAttribute('aria-describedby'), s.getAttribute('aria-label') + ' is described')
    })

    it('gate failures with a slot or role mention become buttons that focus the control', async () => {
        const { dom } = await openWithWordSlot()
        await until(() => dom.root.querySelectorAll('.check').length > 0, 'gate rows')
        const failing = dom.root.querySelectorAll('.check').find(c => c.classList.contains('f') && /word slot/.test(c.textContent))
        assert.ok(failing, 'the word-slots check fails for an open {W} slot')
        const jump = failing.querySelector('.jump')
        assert.ok(jump, 'the slot mention is a button')
        assert.match(jump.textContent, /word slot 2/)
        jump.fire('click', {}, false)
        const group = dom.root.querySelector('[aria-label^="Slot behaviour for word slot 2"]')
        assert.equal(dom.document.activeElement, group.querySelectorAll('button').find(b => b.getAttribute('aria-pressed') === 'true'), 'a wildcard slot has its box disabled, so focus lands on its behaviour control')
        assert.ok(dom.document.activeElement.classList.contains('pulse'), 'focused control is highlighted')
    })

    it('gate ring shows n/total with a description, and help buttons exist on check names', async () => {
        const { dom } = await openWithWordSlot()
        await until(() => dom.root.querySelector('.ring'), 'gate ring')
        const ring = dom.root.querySelector('.ring')
        assert.match(ring.textContent, /^\d+\/\d+$/)
        assert.ok(ring.getAttribute('aria-describedby'))
        assert.match(dom.root.querySelector('.gate-top').querySelector('h2').textContent, /Not ready to approve/)
        const helps = dom.root.querySelectorAll('.check').map(c => c.querySelector('.tipbtn')).filter(Boolean)
        assert.ok(helps.length >= 8, 'check names carry help buttons')
    })

    it('tooltips open on focus, carry the help text, and close on Escape', async () => {
        const { dom } = await openWithWordSlot()
        const btn = dom.root.querySelector('.check').querySelector('.tipbtn')
        btn.fire('focus', {}, false)
        const box = dom.body.querySelector('.tipbox')
        assert.ok(box && !box.hidden, 'tooltip visible on focus')
        assert.ok(box.textContent.length > 20)
        for (const fn of dom.listeners.get('d:keydown')) fn({ key: 'Escape', target: btn, preventDefault() {} })
        assert.equal(box.hidden, true)
    })

    it('typing a literal recalculates with a visible state, persists, and restores after reopening', async () => {
        const { dom, id } = await openWithWordSlot()
        const box = dom.root.querySelector('input[aria-label^="Literal text for word slot 2"]')
        box.value = 'QR'
        box.fire('input', {}, false)
        const regexCard = dom.root.querySelector('.regex').closest('.card')
        assert.ok(regexCard.classList.contains('recalc'), 'regex card shows the recalculating state right away')
        assert.equal(dom.root.querySelector('.rc-status').hidden, false)
        await until(() => !regexCard.classList.contains('recalc'), 'recalculation finishes', 6000)
        assert.match(dom.root.querySelector('.regex').textContent, /QR/)
        const key = 'manie.admin.draft.' + id
        const stored = dom.sandbox.localStorage.getItem(key)
        assert.ok(stored, 'edits saved')
        assert.deepEqual(JSON.parse(stored).literal, ['', 'QR'])
        assert.ok(!/sender|received|from/i.test(stored.replace(/"literal":\["","QR"\]/, '')), 'no SMS text stored')

        dom.setHash('#demo/queue')
        await until(() => !detailLoaded(dom), 'closed')
        dom.setHash('#demo/queue/' + id)
        await until(() => dom.root.querySelector('.restore') && !dom.root.querySelector('.restore').hidden, 'restore bar')
        assert.match(dom.root.querySelector('.restore').textContent, /Restored your unsaved edits/)
        assert.equal(dom.root.querySelector('input[aria-label^="Literal text for word slot 2"]').value, 'QR')

        const discard = dom.root.querySelector('.restore').querySelector('button')
        discard.fire('click', {}, false)
        assert.equal(dom.sandbox.localStorage.getItem(key), null, 'discard clears storage')
        assert.equal(dom.root.querySelector('input[aria-label^="Literal text for word slot 2"]').value, '')
    })

    it('keeps working when localStorage throws', async () => {
        const dom = makeDom('#demo/queue')
        dom.sandbox.localStorage = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() { throw new Error('blocked') } }
        const ctx = vm.createContext(dom.sandbox)
        vm.runInContext(SCRIPT, ctx, { filename: 'admin-inline.js' })
        dom.root.querySelector('input').value = 'demo-token'
        dom.root.querySelector('form').fire('submit', {}, false)
        await until(() => rows(dom).length > 0, 'queue rows with storage blocked')
        dom.root.querySelector('.qlist').fire('click', { target: rows(dom)[0] })
        await until(() => detailLoaded(dom), 'detail with storage blocked')
    })
})

describe('admin UI: free-text, variable slots and siblings (DOM stub, demo data)', () => {
    async function openShapeWithWord() {
        const dom = await bootDesk('#demo/queue')
        await until(() => rows(dom).length > 0, 'queue rows')
        const row = rows(dom).find(r => /via/.test(r.textContent) && r.textContent.includes('{W}'))
        dom.root.querySelector('.qlist').fire('click', { target: row })
        await until(() => dom.root.querySelector('.lit-row'), 'literal boxes')
        return { dom, id: row.getAttribute('data-id') }
    }
    const modeSel = (dom, n) => dom.root.querySelector('[aria-label^="Slot behaviour for word slot ' + n + '"]')
    const pick = (dom, n, mode) => modeSel(dom, n).querySelectorAll('button').find(b => b.getAttribute('data-mode') === mode)
    const pressed = (dom, n) => modeSel(dom, n).querySelectorAll('button').find(b => b.getAttribute('aria-pressed') === 'true').getAttribute('data-mode')
    const settled = dom => !dom.root.querySelector('.regex').closest('.card').classList.contains('recalc')

    it('offers the slot behaviour only on {W} slots, with a tooltip description', async () => {
        const { dom } = await openShapeWithWord()
        assert.ok(modeSel(dom, 2), 'the {W} slot has the control')
        assert.equal(modeSel(dom, 1), null, 'the {W+} slot does not')
        assert.ok(modeSel(dom, 2).getAttribute('aria-describedby'))
        assert.deepEqual(modeSel(dom, 2).querySelectorAll('button').map(b => b.getAttribute('data-mode')), ['wild', 'literal', 'variable', 'free'])
        assert.equal(pressed(dom, 2), 'wild')
        assert.equal(dom.root.querySelector('input[aria-label^="Literal text for word slot 2"]').disabled, true, 'fixed text is present but disabled until Literal')
        pick(dom, 2, 'literal').fire('click', {}, false)
        assert.equal(dom.root.querySelector('input[aria-label^="Literal text for word slot 2"]').disabled, false)
        pick(dom, 2, 'wild').fire('click', {}, false)
    })

    it('marking a slot as varying on purpose clears the word-slots block, and survives a reopen', async () => {
        const { dom, id } = await openShapeWithWord()
        await until(() => dom.root.querySelectorAll('.check').some(c => c.classList.contains('f') && /word slot/.test(c.textContent)), 'blocked at first')
        pick(dom, 2, 'variable').fire('click', {}, false)
        assert.equal(dom.root.querySelector('input[aria-label^="Literal text for word slot 2"]').disabled, true)
        await until(() => settled(dom), 'recalculation', 6000)
        const wordSlots = dom.root.querySelectorAll('.check').find(c => /Word slots/i.test(c.textContent))
        assert.ok(wordSlots && !wordSlots.classList.contains('f'), 'word-slots check passes')
        assert.deepEqual(JSON.parse(dom.sandbox.localStorage.getItem('manie.admin.draft.' + id)).freeWord, [2])

        dom.setHash('#demo/queue')
        await until(() => !detailLoaded(dom), 'closed')
        dom.setHash('#demo/queue/' + id)
        await until(() => dom.root.querySelector('.restore') && !dom.root.querySelector('.restore').hidden, 'restore bar')
        assert.equal(pressed(dom, 2), 'variable')
        pick(dom, 2, 'wild').fire('click', {}, false)
        assert.equal(dom.sandbox.localStorage.getItem('manie.admin.draft.' + id), null, 'back to the server draft stores nothing')
    })

    it('free text shows what it merges, turns the pattern into a bounded capture, and discard resets it', async () => {
        const { dom, id } = await openShapeWithWord()
        pick(dom, 2, 'free').fire('click', {}, false)
        const note = dom.root.querySelectorAll('.lit-note').find(n => /free-text capture/.test(n.textContent))
        assert.ok(note && !note.hidden, 'explains the merge')
        await until(() => settled(dom), 'recalculation', 6000)
        assert.match(dom.root.querySelector('.regex').textContent, /\{1,60\}\?/)
        assert.match(dom.root.querySelector('ul.notes').textContent, /bounded free-text capture/)
        assert.deepEqual(JSON.parse(dom.sandbox.localStorage.getItem('manie.admin.draft.' + id)).freeText, [2])
        const discard = dom.root.querySelector('.restore')
        assert.equal(discard.hidden, true, 'a fresh edit is not a restore')
        dom.setHash('#demo/queue')
        await until(() => !detailLoaded(dom), 'closed')
        dom.setHash('#demo/queue/' + id)
        await until(() => dom.root.querySelector('.restore') && !dom.root.querySelector('.restore').hidden, 'restore bar')
        assert.equal(pressed(dom, 2), 'free')
        dom.root.querySelector('.restore').querySelector('button').fire('click', {}, false)
        assert.equal(pressed(dom, 2), 'wild')
        assert.equal(dom.sandbox.localStorage.getItem('manie.admin.draft.' + id), null)
    })

    it('the gate panel lists sibling shapes with deep links to them', async () => {
        const { dom } = await openShapeWithWord()
        await until(() => dom.root.querySelector('.sibs'), 'sibling section')
        await until(() => !/Checking/.test(dom.root.querySelector('.sibs-sum').textContent), 'sibling result')
        const sum = dom.root.querySelector('.sibs-sum').textContent
        assert.match(sum, /^\d+ of \d+$|^None$/)
        const links = dom.root.querySelectorAll('a.sib')
        for (const a of links) {
            assert.match(a.getAttribute('href'), /^#demo\/queue\/[0-9a-f]{16}/)
            assert.match(a.getAttribute('aria-label'), /covered/)
        }
        assert.ok(dom.root.querySelector('.sibs').querySelector('.tipbtn'), 'the section explains itself')
    })

    it('shows the optional final period on the regex card', async () => {
        const { dom } = await openShapeWithWord()
        const perk = dom.root.querySelector('.perk')
        if (/\\\.\?$/.test(dom.root.querySelector('.regex').textContent)) assert.match(perk.textContent, /optional/)
        else assert.equal(perk, null)
    })
})

describe('admin UI: send a live pattern back to the queue (DOM stub, demo data)', () => {
    const sendButtons = dom => dom.root.querySelectorAll('button').filter(b => /Send back to queue|Sending back/.test(b.textContent))
    const overlay = dom => dom.body.querySelector('.overlay')
    const modalButton = (dom, re) => overlay(dom).querySelectorAll('button').find(b => re.test(b.textContent))

    async function liveDesk() {
        const dom = await bootDesk('#demo/live')
        await until(() => sendButtons(dom).length > 0, 'live cards')
        return dom
    }

    it('every live card with a known shape carries the button, and clicking asks first', async () => {
        const dom = await liveDesk()
        assert.equal(sendButtons(dom).length, 5)
        const killedBefore = dom.root.querySelectorAll('.live-card.off').length
        sendButtons(dom)[0].fire('click', {}, false)
        const text = overlay(dom).textContent
        assert.match(text, /Send this pattern back to the queue/)
        assert.match(text, /switched off for everyone on their next config refresh/)
        assert.match(text, /earlier edits are not kept/)
        modalButton(dom, /Cancel/).fire('click', {}, false)
        assert.equal(overlay(dom), null)
        assert.equal(dom.getHash(), '#demo/live', 'cancel changes nothing')
        assert.equal(dom.root.querySelectorAll('.live-card.off').length, killedBefore)
    })

    it('confirming switches the card off and opens the shape in the queue', async () => {
        const dom = await liveDesk()
        sendButtons(dom)[0].fire('click', {}, false)
        modalButton(dom, /^Send back/).fire('click', {}, false)
        assert.equal(overlay(dom), null, 'dialog closes at once')
        assert.ok(sendButtons(dom).some(b => /Sending back/.test(b.textContent) && b.disabled), 'a calm busy state')
        await until(() => /^#demo\/queue\/[0-9a-f]{16}$/.test(dom.getHash()), 'address moves to the shape')
        await until(() => detailLoaded(dom), 'shape detail opened')
        assert.match(dom.root.querySelector('.toasts').textContent, /sent back to the queue/)
    })

    it('shows the reason and keeps the card when the server refuses', async () => {
        const dom = await liveDesk()
        sendButtons(dom)[1].fire('click', {}, false)
        modalButton(dom, /^Send back/).fire('click', {}, false)
        await until(() => /^#demo\/queue\//.test(dom.getHash()), 'first send-back done')
        dom.setHash('#demo/live')
        await until(() => sendButtons(dom).length > 0, 'live cards again')
        sendButtons(dom)[1].fire('click', {}, false)
        modalButton(dom, /^Send back/).fire('click', {}, false)
        await until(() => dom.root.querySelector('[role="alert"]'), 'error toast')
        assert.match(dom.root.querySelector('[role="alert"]').textContent, /Send back failed: not current/)
        assert.ok(sendButtons(dom).every(b => !/Sending back/.test(b.textContent)), 'busy state cleared')
    })
})
