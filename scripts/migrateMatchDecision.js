require('dotenv').config();

const { MongoClient } = require('mongodb');
const { normalizeResultForMigration } = require('../utils/matchDecision');

async function migrateMatchDecisions() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI není nastaveno.');

    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    const applyChanges = process.argv.includes('--apply');
    try {
        await client.connect();
        const collection = client.db('telhtipovaka').collection('matches');
        const matches = await collection.find({
            $or: [
                { result: { $type: 'object' } },
                { scoreHome: { $exists: true } },
                { scoreAway: { $exists: true } },
                { ot: { $type: 'bool' } },
                { decidedIn: { $exists: true } }
            ]
        }).toArray();
        const operations = [];
        let unavailable = 0;

        matches.forEach(match => {
            const legacyResult = match.result && typeof match.result === 'object' ? { ...match.result } : {};
            [
                'scoreHome',
                'scoreAway',
                'decidedIn',
                'overtimeSplitUnavailable',
                'shootoutScoreHome',
                'shootoutScoreAway',
                'shootout',
                'isShootout',
                'so'
            ].forEach(field => {
                if (legacyResult[field] == null && match[field] != null) legacyResult[field] = match[field];
            });
            if (typeof legacyResult.ot !== 'boolean' && typeof match.ot === 'boolean') {
                legacyResult.ot = match.ot;
            }
            const result = normalizeResultForMigration(legacyResult);
            if (result.overtimeSplitUnavailable) unavailable++;
            if (JSON.stringify(result) === JSON.stringify(match.result)) return;
            operations.push({
                updateOne: {
                    filter: { _id: match._id },
                    update: { $set: { result } }
                }
            });
        });

        if (applyChanges && operations.length) {
            await collection.bulkWrite(operations, { ordered: false });
        }

        console.log(JSON.stringify({
            mode: applyChanges ? 'applied' : 'dry-run',
            matchesChecked: matches.length,
            matchesToUpdate: operations.length,
            overtimeSplitUnavailable: unavailable
        }, null, 2));
    } finally {
        await client.close();
    }
}

migrateMatchDecisions().catch(error => {
    console.error('Migraci výsledků zápasů se nepodařilo dokončit:', error);
    process.exitCode = 1;
});