const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const { startServer, submission, TOKEN, MemoryStore } = require('./helpers')
const { shapeId: rawShapeId, canonicalSkeleton } = require('../../lib/manie/anonymize')

const shapeId = (skeleton, carrier = 'mtn') => rawShapeId(canonicalSkeleton(skeleton), carrier)
const PROXY_ENV = { MANIE_ADMIN_TOKEN: TOKEN, MANIE_TRUST_PROXY: '1', MANIE_HASH_SALT: 'send-back-salt-0123456789abcdef' }
const NOVEL = 'Dear customer {N} RWF has been moved to {W+} ({PH}) on {TS}. Fee: {N} RWF. Balance: {N} RWF.'
const ip = (n) => ({ 'X-Forwarded-For': `203.0.113.${n}` })

async function withServer(options, fn) {
    const server = await startServer(options)
    try {
        await fn(server)
    } finally {
        await server.close()
    }
}

async function quiet(fn) {
    const original = { error: console.error, warn: console.warn }
    console.error = () => {}
    console.warn = () => {}
    try {
        return await fn()
    } finally {
        console.error = original.error
        console.warn = original.warn
    }
}

function failingOnce(match) {
    const inner = new MemoryStore()
    const state = { armed: false, fired: 0 }
    const store = new Proxy(inner, {
        get(target, prop) {
            const value = target[prop]
            if (typeof value !== 'function') return value
            return (...args) => {
                if (state.armed && match(prop, args)) {
                    state.armed = false
                    state.fired += 1
                    return Promise.reject(new Error('injected storage failure'))
                }
                return value.apply(target, args)
            }
        },
    })
    return { store, state }
}

async function approveOne(s, n = 1) {
    assert.equal((await s.admin('POST', '/vocab', { add: ['moved'] })).status, 200)
    await s.submit(submission([{ skeleton: NOVEL, carrier: 'mtn' }]), ip(n))
    const id = shapeId(NOVEL)
    const draft = (await s.admin('POST', `/shape/${id}/redraft`, { type: 'transfer' })).json.draft
    const approved = await s.admin('POST', `/shape/${id}/approve`, { draft })
    assert.equal(approved.status, 200, approved.text)
    return { id, patternId: approved.json.id, draft }
}

const servedIds = async (s) => (await s.request('GET', '/manie/sms-formats')).json.patterns.map((p) => p.id)

describe('sending a live pattern back to the queue', () => {
    it('GET /approved tells which shape wrote each pattern', async () => {
        await withServer({ env: PROXY_ENV }, async (s) => {
            const { id, patternId } = await approveOne(s)
            const list = (await s.admin('GET', '/approved')).json.approved
            assert.equal(list.find((p) => p.id === patternId).shapeId, id)
        })
    })

    it('switches the pattern off and reopens the shape in one call', async () => {
        await withServer({ env: PROXY_ENV }, async (s) => {
            const { id, patternId } = await approveOne(s)
            assert.ok((await servedIds(s)).includes(patternId))
            const res = await s.admin('POST', `/approved/${patternId}/send-back`)
            assert.equal(res.status, 200, res.text)
            assert.equal(res.json.shapeId, id)
            assert.equal(res.json.revision, 2)
            assert.equal(res.json.enabled, false)
            assert.ok(!(await servedIds(s)).includes(patternId), 'no longer served')
            const view = (await s.admin('GET', `/shape/${id}`)).json.shape
            assert.equal(view.status, 'pending')
            assert.deepEqual(view.previousApprovedIds, [patternId])
            assert.equal((await s.admin('GET', '/pending?limit=10')).json.shapes.length, 1)
            const redraft = await s.admin('POST', `/shape/${id}/redraft`, {})
            assert.match(redraft.json.draft.id, /-r2$/, 'the draft is rebuilt under a new id')
        })
    })

    it('the shape can be approved again afterwards, and the old id stays off', async () => {
        await withServer({ env: PROXY_ENV }, async (s) => {
            const { id, patternId } = await approveOne(s)
            assert.equal((await s.admin('POST', `/approved/${patternId}/send-back`)).status, 200)
            const redraft = (await s.admin('POST', `/shape/${id}/redraft`, { type: 'receive' })).json.draft
            const second = await s.admin('POST', `/shape/${id}/approve`, { draft: redraft })
            assert.equal(second.status, 200, second.text)
            const served = await servedIds(s)
            assert.ok(served.includes(second.json.id))
            assert.ok(!served.includes(patternId))
        })
    })

    it('a second call, a pattern already killed by hand and an unknown id are answered plainly', async () => {
        await withServer({ env: PROXY_ENV }, async (s) => {
            const { id, patternId } = await approveOne(s)
            assert.equal((await s.admin('POST', `/approved/${patternId}/disable`)).status, 200)
            const first = await s.admin('POST', `/approved/${patternId}/send-back`)
            assert.equal(first.status, 200, 'a killed pattern can still be sent back')
            const again = await s.admin('POST', `/approved/${patternId}/send-back`)
            assert.equal(again.status, 409)
            assert.equal(again.json.error, 'not_current')
            assert.equal((await s.admin('GET', `/shape/${id}`)).json.shape.revision, 2, 'the revision moved once')
            assert.equal((await s.admin('POST', '/approved/no-such-pattern-v1/send-back')).status, 404)
            assert.equal((await s.admin('POST', '/approved/Bad Id/send-back')).status, 404)
        })
    })

    it('refuses while an approval of the shape is unfinished', async () => {
        const { store, state } = failingOnce((prop, args) => prop === 'hset' && String(args[0]).startsWith('manie:shape:') && args[1] && args[1].status === 'approved')
        await quiet(() =>
            withServer({ env: PROXY_ENV, store }, async (s) => {
                assert.equal((await s.admin('POST', '/vocab', { add: ['moved'] })).status, 200)
                await s.submit(submission([{ skeleton: NOVEL, carrier: 'mtn' }]), ip(3))
                const id = shapeId(NOVEL)
                const draft = (await s.admin('POST', `/shape/${id}/redraft`, { type: 'transfer' })).json.draft
                state.armed = true
                assert.equal((await s.admin('POST', `/shape/${id}/approve`, { draft })).status, 503)
                const res = await s.admin('POST', `/approved/${draft.id}/send-back`)
                assert.equal(res.status, 409, res.text)
                assert.equal(res.json.error, 'approval_in_progress')
                assert.ok((await servedIds(s)).includes(draft.id), 'the pattern was left alone')
            })
        )
    })

    it('a pattern that does not record its shape cannot be sent back', async () => {
        await withServer({ env: PROXY_ENV }, async (s) => {
            const { patternId } = await approveOne(s)
            const raw = await s.store.hget('manie:approved', patternId)
            delete raw.sourceShapeId
            await s.store.hset('manie:approved', { [patternId]: raw })
            const res = await s.admin('POST', `/approved/${patternId}/send-back`)
            assert.equal(res.status, 409)
            assert.equal(res.json.error, 'no_source_shape')
            assert.ok((await servedIds(s)).includes(patternId))
        })
    })

    it('puts the pattern back on when the reopen fails, so there is no half state', async () => {
        const { store, state } = failingOnce((prop, args) => prop === 'hset' && args[1] && args[1].status === 'pending' && args[1].revision === 2)
        await quiet(() =>
            withServer({ env: PROXY_ENV, store }, async (s) => {
                const { id, patternId } = await approveOne(s)
                state.armed = true
                const res = await s.admin('POST', `/approved/${patternId}/send-back`)
                assert.equal(res.status, 503, res.text)
                assert.equal(state.fired, 1)
                assert.ok((await servedIds(s)).includes(patternId), 'still served')
                assert.equal((await s.admin('GET', `/shape/${id}`)).json.shape.status, 'approved')
                const retry = await s.admin('POST', `/approved/${patternId}/send-back`)
                assert.equal(retry.status, 200, retry.text)
                assert.ok(!(await servedIds(s)).includes(patternId))
            })
        )
    })

    it('keeps the pattern off when the reopen fails after the shape is already pending, and a retry finishes it', async () => {
        const { store, state } = failingOnce((prop, args) => prop === 'hdel' && String(args[0]).startsWith('manie:shape:') && args[1] === 'approvedId')
        await quiet(() =>
            withServer({ env: PROXY_ENV, store }, async (s) => {
                const { id, patternId } = await approveOne(s)
                state.armed = true
                const res = await s.admin('POST', `/approved/${patternId}/send-back`)
                assert.equal(res.status, 503, res.text)
                assert.equal(state.fired, 1)
                assert.ok(!(await servedIds(s)).includes(patternId), 'not served')
                assert.equal((await s.admin('GET', `/shape/${id}`)).json.shape.status, 'pending')
                const retry = await s.admin('POST', `/approved/${patternId}/send-back`)
                assert.equal(retry.status, 200, retry.text)
                assert.equal(retry.json.enabled, false)
                assert.ok(!(await servedIds(s)).includes(patternId))
                const again = await s.admin('POST', `/approved/${patternId}/send-back`)
                assert.equal(again.status, 409)
            })
        )
    })
})
