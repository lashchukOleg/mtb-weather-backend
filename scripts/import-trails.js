// Load trails extracted by build_trails.py into MongoDB.
// Usage: MONGODB_URI=... node scripts/import-trails.js trails.ndjson regions.json [areas.ndjson]
//   regions.json: {"poland": <GeoJSON MultiPolygon>, "czech-republic": ...}
//   areas.ndjson: bike parks and trail centres from build_trails.py --areas (optional)
// The new data is written to a temporary collection and swapped in at the end,
// so the site keeps working with the old data while the import runs.
const fs = require('fs');
const readline = require('readline');
const mongoose = require('mongoose');
const { TRAILS, REGIONS, AREAS } = require('../localTrails');
const { toArea } = require('../discipline');

const BATCH = 1000;

// Overpass-shaped element -> stored document (coordinates as [lon, lat] for MongoDB)
function toDoc(el, region) {
    const toLine = geom => geom.map(p => [p.lon, p.lat]);
    if (el.type === 'way') {
        return {
            _id: `way/${el.id}`, group: el.group, region, tags: el.tags,
            geo: { type: 'LineString', coordinates: toLine(el.geometry) }
        };
    }
    return {
        _id: `relation/${el.id}`, group: el.group, region, tags: el.tags,
        refs: el.members.map(m => m.ref),
        geo: { type: 'MultiLineString', coordinates: el.members.map(m => toLine(m.geometry)) }
    };
}

// Areas that discipline.js accepts -> stored document, or null
function toAreaDoc(raw, region) {
    const area = toArea(raw);
    if (!area) return null;
    return { _id: raw.id, region, discipline: area.discipline, name: area.name, tags: raw.tags, geo: raw.geo };
}

async function importAreas(db, file, region) {
    const tmpName = `${AREAS}_import`;
    await db.collection(tmpName).drop().catch(() => {});
    const tmp = db.collection(tmpName);
    await tmp.createIndex({ geo: '2dsphere' });
    const counts = {};
    let ignored = 0;
    let rejected = 0;
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
        if (!line.trim()) continue;
        const raw = JSON.parse(line);
        const doc = toAreaDoc(raw, region);
        if (!doc) { ignored++; continue; }
        try {
            await tmp.insertOne(doc);
            counts[doc.discipline] = (counts[doc.discipline] || 0) + 1;
            console.log(`  ${doc.discipline}: ${doc.name || '(no name)'} ${doc._id}`);
        } catch (e) {
            rejected++; // MongoDB refuses some OSM polygons (self-crossing rings)
            console.log(`  skipped invalid area ${doc._id} ${doc.name || ''}: ${e.message.slice(0, 120)}`);
        }
    }
    const kept = Object.values(counts).reduce((a, b) => a + b, 0);
    console.log(`Areas: kept ${kept} ${JSON.stringify(counts)}, not a bike park/trail centre ${ignored}, invalid ${rejected}`);
    if (!kept) {
        await tmp.drop().catch(() => {});
        console.log('No areas kept, the old ones stay');
        return;
    }
    await tmp.rename(AREAS, { dropTarget: true });
}

async function main() {
    const [trailsFile, regionsFile, areasFile] = process.argv.slice(2);
    if (!process.env.MONGODB_URI || !trailsFile || !regionsFile) {
        console.error('Usage: MONGODB_URI=... node scripts/import-trails.js trails.ndjson regions.json');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGODB_URI);
    const db = mongoose.connection.db;
    const tmpName = `${TRAILS}_import`;
    await db.collection(tmpName).drop().catch(() => {});
    const tmp = db.collection(tmpName);
    // The index is created first so that every inserted geometry is checked.
    await tmp.createIndex({ geo: '2dsphere' });
    await tmp.createIndex({ group: 1 });

    const regions = JSON.parse(fs.readFileSync(regionsFile, 'utf8'));
    const regionName = Object.keys(regions).join('+');

    let batch = [];
    let inserted = 0;
    let rejected = 0;
    const flush = async () => {
        if (!batch.length) return;
        try {
            const r = await tmp.insertMany(batch, { ordered: false });
            inserted += r.insertedCount;
        } catch (e) {
            // Some OSM geometries are invalid for MongoDB (e.g. self-crossing at a pole); skip just those
            if (e.code === 8000 || /quota|space/i.test(e.message)) throw e; // out of space: stop
            inserted += e.result?.insertedCount ?? e.insertedCount ?? 0;
            rejected += (e.writeErrors || []).length;
        }
        batch = [];
    };

    const rl = readline.createInterface({ input: fs.createReadStream(trailsFile), crlfDelay: Infinity });
    for await (const line of rl) {
        if (!line.trim()) continue;
        batch.push(toDoc(JSON.parse(line), regionName));
        if (batch.length >= BATCH) {
            await flush();
            if (inserted % 20000 < BATCH) console.log(`  ${inserted} trails loaded...`);
        }
    }
    await flush();
    console.log(`Loaded ${inserted} trails, skipped ${rejected} invalid geometries`);
    if (!inserted) throw new Error('Nothing was loaded, keeping the old data');

    await tmp.rename(TRAILS, { dropTarget: true });

    // Countries covered by the database
    const reg = db.collection(REGIONS);
    await reg.createIndex({ geo: '2dsphere' });
    await reg.deleteMany({});
    for (const [name, geo] of Object.entries(regions)) {
        try {
            await reg.insertOne({ _id: name, geo, importedAt: new Date() });
            console.log(`Region ${name} saved`);
        } catch (e) {
            // Border rejected by MongoDB: use the box around the country instead
            const pts = geo.coordinates.flat(2);
            const lons = pts.map(p => p[0]), lats = pts.map(p => p[1]);
            const [w, e2, s, n] = [Math.min(...lons), Math.max(...lons), Math.min(...lats), Math.max(...lats)];
            await reg.insertOne({
                _id: name, importedAt: new Date(), approximate: true,
                geo: { type: 'Polygon', coordinates: [[[w, s], [e2, s], [e2, n], [w, n], [w, s]]] }
            });
            console.log(`Region ${name} saved as a box (border rejected: ${e.message})`);
        }
    }

    if (areasFile && fs.existsSync(areasFile)) await importAreas(db, areasFile, regionName);

    const stats = await db.stats();
    const mb = n => (n / 1024 / 1024).toFixed(1) + ' MB';
    console.log(`Database size: data ${mb(stats.dataSize)}, storage ${mb(stats.storageSize)}, indexes ${mb(stats.indexSize)} (free Atlas limit: 512 MB)`);
    await mongoose.disconnect();
}

if (require.main === module) {
    main().catch(async e => {
        console.error('Import failed:', e.message);
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
    });
}

module.exports = { toDoc, toAreaDoc };
