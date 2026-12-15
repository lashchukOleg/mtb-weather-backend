// Geocoder fallback: run with `npm test` (uses local stand-in servers, no internet)
const assert = require('assert');
const http = require('http');

function server(handler) {
    return new Promise(resolve => {
        const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
    });
}
const base = s => `http://127.0.0.1:${s.address().port}/`;
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };

(async () => {
    const hits = [];
    let nominatimMode = 'refuse';
    const nominatim = await server((req, res) => {
        hits.push('nominatim');
        if (nominatimMode === 'refuse') { res.statusCode = 629; return res.end('Bandwidth limit exceeded'); }
        if (nominatimMode === 'empty') return json(res, []);
        json(res, [{ display_name: 'Karpacz, Polska', lat: '50.77', lon: '15.75' }]);
    });
    let openMeteoMode = 'ok';
    const openMeteo = await server((req, res) => {
        hits.push('open-meteo');
        const q = new URL(req.url, 'http://x').searchParams;
        assert.strictEqual(q.get('language'), 'pl');
        if (openMeteoMode === 'down') { res.statusCode = 503; return res.end(); }
        if (openMeteoMode === 'empty') return json(res, {});
        json(res, { results: [{ name: q.get('name'), latitude: 50.82, longitude: 15.52, admin2: 'powiat karkonoski', admin1: 'Dolnośląskie', country: 'Polska' }] });
    });
    const photon = await server((req, res) => {
        hits.push('photon');
        json(res, { features: [{ geometry: { coordinates: [15.9, 50.7] }, properties: { name: 'Harrachov', state: 'Liberecký kraj', country: 'Česko' } }] });
    });

    process.env.NOMINATIM_URL = base(nominatim);
    process.env.OPENMETEO_GEOCODING_URL = base(openMeteo);
    process.env.PHOTON_URL = base(photon);
    const ts = require('../trailSearch');
    const quiet = console.warn; console.warn = () => {};

    // Nominatim refuses -> Open-Meteo answers
    let place = await ts.geocodeCity('Szklarska Poręba', 'pl');
    assert.deepStrictEqual(place, { name: 'Szklarska Poręba, powiat karkonoski, Dolnośląskie, Polska', lat: 50.82, lon: 15.52 });
    assert.deepStrictEqual(hits, ['nominatim', 'open-meteo']);

    // Cached: no second request
    hits.length = 0;
    await ts.geocodeCity('szklarska poręba', 'pl');
    assert.deepStrictEqual(hits, []);

    // Nominatim refused a moment ago: it is skipped for now
    hits.length = 0;
    await ts.geocodeCity('Karpacz', 'pl');
    assert.deepStrictEqual(hits, ['open-meteo']);
    ts._resetGeocoderPauses();

    // Nominatim and Open-Meteo fail -> Photon
    hits.length = 0;
    openMeteoMode = 'down';
    place = await ts.geocodeCity('Harrachov', 'pl');
    assert.strictEqual(place.name, 'Harrachov, Liberecký kraj, Česko');
    assert.deepStrictEqual(hits, ['nominatim', 'open-meteo', 'photon']);

    // Nominatim works again -> used directly
    ts._resetGeocoderPauses();
    hits.length = 0;
    nominatimMode = 'ok';
    place = await ts.geocodeCity('Zakopane', 'pl');
    assert.strictEqual(place.lat, 50.77);
    assert.deepStrictEqual(hits, ['nominatim']);

    // Nominatim says "nothing found" -> 404 without asking the backups
    hits.length = 0;
    nominatimMode = 'empty';
    await assert.rejects(ts.geocodeCity('Nowhereville', 'pl'), e => e.code === 'CITY_NOT_FOUND' && e.status === 404);
    assert.deepStrictEqual(hits, ['nominatim']);

    // Everything down -> GEOCODER_DOWN with the reasons
    nominatimMode = 'refuse';
    ts._resetGeocoderPauses();
    photon.close();
    await assert.rejects(ts.geocodeCity('Wisła', 'pl'), e => e.code === 'GEOCODER_DOWN' && /nominatim: HTTP 629/.test(e.detail) && /open-meteo: HTTP 503/.test(e.detail) && /photon:/.test(e.detail));

    console.warn = quiet;
    nominatim.close(); openMeteo.close();
    console.log('geocoder fallback tests passed');
})().catch(e => { console.error(e); process.exit(1); });
