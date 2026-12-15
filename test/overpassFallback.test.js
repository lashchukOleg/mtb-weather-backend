// Overpass fallback: run with `npm test` (uses local stand-in servers, no internet)
const assert = require('assert');
const http = require('http');

function server(handler) {
    return new Promise(resolve => {
        const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
    });
}
const url = s => `http://127.0.0.1:${s.address().port}/api/interpreter`;

(async () => {
    const hits = [];
    const busy = await server((req, res) => { hits.push('busy'); res.statusCode = 429; res.end('Too many requests'); });
    const broken = await server((req, res) => { hits.push('broken'); res.setHeader('content-type', 'text/html'); res.end('<html><p><strong style="color:#FF0000">Error</strong>: runtime error: open64: 2 No such file</p></html>'); });
    const good = await server((req, res) => { hits.push('good'); res.setHeader('content-type', 'application/json'); res.end('{"elements":[{"type":"way","id":1}]}'); });

    process.env.OVERPASS_URLS = [url(busy), url(broken), url(good)].join(',');
    const ts = require('../trailSearch');

    const data = await ts.runOverpass('[out:json];');
    assert.strictEqual(data.elements.length, 1);
    assert.deepStrictEqual(hits, ['busy', 'broken', 'good']);

    // The server that worked is tried first next time
    hits.length = 0;
    await ts.runOverpass('[out:json];');
    assert.deepStrictEqual(hits, ['good']);

    // All servers failing -> TRAILS_BUSY with details
    good.close();
    await new Promise(r => setTimeout(r, 50));
    hits.length = 0;
    await assert.rejects(ts.runOverpass('[out:json];'), err => {
        assert.strictEqual(err.code, 'TRAILS_BUSY');
        assert.match(err.detail, /HTTP 429/);
        assert.match(err.detail, /runtime error/);
        return true;
    });

    busy.close(); broken.close();
    console.log('Overpass fallback tests passed');
})().catch(e => { console.error(e); process.exit(1); });
