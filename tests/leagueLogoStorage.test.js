const test = require('node:test');
const assert = require('node:assert/strict');
const {
    createStoredLeagueLogoHandler,
    getStoredLeagueLogoBuffer
} = require('../utils/leagueLogoStorage');

function createResponse() {
    return {
        headers: {},
        set(name, value) {
            this.headers[name] = value;
            return this;
        },
        send(body) {
            this.body = body;
            return this;
        }
    };
}

test('serves a league logo from stored database bytes when its file is missing', async () => {
    const filename = 'league-0123456789abcdef01234567.png';
    const imageBuffer = Buffer.from('png-data');
    const response = createResponse();
    let queriedFilename;
    let nextCalled = false;
    const handler = createStoredLeagueLogoHandler(async requestedFilename => {
        queriedFilename = requestedFilename;
        return { logoData: imageBuffer };
    });

    await handler({ path: `/${filename}` }, response, () => { nextCalled = true; });

    assert.equal(queriedFilename, filename);
    assert.equal(response.body, imageBuffer);
    assert.equal(response.headers['Content-Type'], 'image/png');
    assert.match(response.headers['Cache-Control'], /immutable/);
    assert.equal(nextCalled, false);
});

test('falls through when no stored logo is available', async () => {
    const response = createResponse();
    let nextCalled = false;
    const handler = createStoredLeagueLogoHandler(async () => null);

    await handler({ path: '/league-0123456789abcdef01234567.png' }, response, () => { nextCalled = true; });

    assert.equal(nextCalled, true);
    assert.equal(response.body, undefined);
});

test('does not query the database for non-generated image names', async () => {
    const response = createResponse();
    let queried = false;
    let nextCalled = false;
    const handler = createStoredLeagueLogoHandler(async () => { queried = true; });

    await handler({ path: '/../logo.png' }, response, () => { nextCalled = true; });

    assert.equal(queried, false);
    assert.equal(nextCalled, true);
});

test('reads MongoDB binary values as buffers', () => {
    const imageBuffer = Buffer.from('png-data');

    assert.equal(getStoredLeagueLogoBuffer(imageBuffer), imageBuffer);
    assert.deepEqual(getStoredLeagueLogoBuffer({ value: () => imageBuffer }), imageBuffer);
    assert.equal(getStoredLeagueLogoBuffer({}), null);
});