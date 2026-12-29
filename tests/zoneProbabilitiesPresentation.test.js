const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../public/js/zone-probabilities.js'), 'utf8');
const standingsTemplate = fs.readFileSync(path.join(__dirname, '../utils/fileUtils.js'), 'utf8');
const standingsStyles = fs.readFileSync(path.join(__dirname, '../public/css/modern-design.css'), 'utf8');

test('probability labels show compact percentages without horizontal scrolling', () => {
    assert.match(standingsStyles, /\.zone-probability-values\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*justify-content:\s*space-between;/);
    assert.doesNotMatch(standingsStyles, /\.zone-probability-values\s*\{[^}]*overflow-x:\s*auto;/);
    assert.match(standingsStyles, /\.zone-probability-value\s*\{[^}]*white-space:\s*nowrap;/);
});

test('standings template separates the regular table and the probability overview', () => {
    assert.match(
        standingsTemplate,
        /data-standings-view-toggle="table"[\s\S]*?data-standings-view-toggle="probabilities"/
    );
    assert.match(standingsTemplate, /data-standings-view-panel="table"[\s\S]*?data-standings-view-panel="probabilities"/);
    assert.match(standingsTemplate, /data-zone-probability-view-row data-zone-probability-group=/);
    assert.doesNotMatch(standingsTemplate, /\$\{zoneProbHtml}/);
    assert.doesNotMatch(standingsTemplate, /zone-prob-pill|zone-probability-badge/);
});

test('standings switches share the segmented tabs component', () => {
    assert.match(standingsTemplate, /class="standings-mode-switch segmented-tabs"/);
    assert.match(standingsTemplate, /class="standings-view-switch segmented-tabs"/);
    assert.match(standingsTemplate, /class="clinch-mode-tabs segmented-tabs"/);
    assert.doesNotMatch(standingsTemplate, /class="mini-pill/);
});

test('team stats controls show clinch coloring modes instead of team search', () => {
    assert.match(
        standingsTemplate,
        /class="team-stats-controls control-bubble"[\s\S]*?class="clinch-mode-tabs segmented-tabs"/
    );
    assert.doesNotMatch(standingsTemplate, /data-team-search|team-stats-search/);
});

test('probability view renders a discrete colored segment and exact value for each zone', async () => {
    const bar = {
        children: [],
        setAttribute(name, value) {
            this[name] = value;
        },
        replaceChildren(...children) {
            this.children = children;
        }
    };
    const values = {
        children: [],
        replaceChildren(...children) {
            this.children = children;
        }
    };
    const row = {
        dataset: {
            zoneProbabilityGroup: 'default',
            zoneProbabilityTeam: '5'
        },
        querySelector(selector) {
            if (selector === '[data-zone-probability-bar]') return bar;
            if (selector === '[data-zone-probability-values]') return values;
            return null;
        }
    };
    const loading = { remove() { this.removed = true; } };
    const createToggle = name => ({
        dataset: { standingsViewToggle: name },
        classList: { toggle(className, active) { this[className] = active; } },
        attributes: {},
        addEventListener(event, callback) { this.onClick = callback; },
        setAttribute(name, value) { this.attributes[name] = value; }
    });
    const toggles = [createToggle('table'), createToggle('probabilities')];
    const tablePanel = { dataset: { standingsViewPanel: 'table' }, hidden: false };
    const probabilityPanel = { dataset: { standingsViewPanel: 'probabilities' }, hidden: true };
    const panels = [tablePanel, probabilityPanel];
    const table = {
        dataset: { quarterfinal: '4', playin: '8', relegation: '2' },
        querySelector: selector => selector === '[data-zone-probability-loading]' ? loading : null,
        querySelectorAll(selector) {
            if (selector === '[data-zone-probability-view-row]') return [row];
            if (selector === '[data-zone-probability-loading]') return [loading];
            if (selector === '[data-standings-view-toggle]') return toggles;
            if (selector === '[data-standings-view-panel]') return panels;
            return [];
        }
    };
    vm.runInNewContext(script, {
        document: {
            currentScript: { dataset: { jobId: 'test-job' } },
            querySelector: () => table,
            createElement: tagName => ({
                tagName,
                style: {},
                attributes: {},
                setAttribute(name, value) {
                    this.attributes[name] = value;
                }
            })
        },
        fetch: async () => ({
            ok: true,
            json: async () => ({
                status: 'complete',
                zoneProbabilities: {
                    default: {
                        5: {
                            quarterfinal: 25.12345,
                            playin: 0,
                            neutral: 74.87655,
                            relegation: 0,
                            zoneSlots: { quarterfinal: 4, playin: 4, neutral: 4, relegation: 2 },
                            sampledZones: { quarterfinal: true, playin: false, neutral: true, relegation: false },
                            possibleZones: { quarterfinal: true, playin: true, neutral: true, relegation: false }
                        }
                    }
                }
            })
        }),
        encodeURIComponent,
        window: { setTimeout() {} }
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(bar.children.map(segment => segment.className), [
        'zone-probability-segment zone-probability-segment--quarterfinal',
        'zone-probability-segment zone-probability-segment--playin',
        'zone-probability-segment zone-probability-segment--neutral',
        'zone-probability-segment zone-probability-segment--relegation'
    ]);
    assert.deepEqual(bar.children.map(segment => segment.style.width), ['25.12345%', '0%', '74.87655%', '0%']);
    assert.deepEqual(values.children.map(value => value.textContent), [
        '25,12%', '>0,00%', '74,88%', '0%'
    ]);
    assert.deepEqual(values.children.map(value => value.attributes['aria-label']), [
        'Top 4: 25,12%', 'Předkolo · Top 8: >0,00%', 'Mimo play-off: 74,88%', 'Baráž / sestup: 0%'
    ]);
    assert.equal(bar['aria-label'], 'Top 4: 25,12%, Předkolo · Top 8: >0,00%, Mimo play-off: 74,88%, Baráž / sestup: 0%');
    assert.equal(loading.removed, true);

    toggles[1].onClick();
    assert.equal(tablePanel.hidden, true);
    assert.equal(probabilityPanel.hidden, false);
    assert.equal(toggles[0].attributes['aria-pressed'], 'false');
    assert.equal(toggles[1].attributes['aria-pressed'], 'true');
});

test('probability view omits zones that have no places in the group', async () => {
    const bar = {
        children: [],
        setAttribute(name, value) { this[name] = value; },
        replaceChildren(...children) { this.children = children; }
    };
    const values = { children: [], replaceChildren(...children) { this.children = children; } };
    const row = {
        dataset: { zoneProbabilityGroup: 'default', zoneProbabilityTeam: '1' },
        querySelector(selector) {
            if (selector === '[data-zone-probability-bar]') return bar;
            if (selector === '[data-zone-probability-values]') return values;
            return null;
        }
    };
    const table = {
        dataset: { quarterfinal: '4', playin: '4', relegation: '1' },
        querySelector: () => null,
        querySelectorAll(selector) {
            if (selector === '[data-zone-probability-view-row]') return [row];
            return [];
        }
    };

    vm.runInNewContext(script, {
        document: {
            currentScript: { dataset: { jobId: 'test-job' } },
            querySelector: () => table,
            createElement: () => ({ style: {}, setAttribute() {} })
        },
        fetch: async () => ({
            ok: true,
            json: async () => ({
                status: 'complete',
                zoneProbabilities: {
                    default: {
                        1: {
                            quarterfinal: 80,
                            playin: 0,
                            neutral: 0,
                            relegation: 20,
                            zoneSlots: { quarterfinal: 4, playin: 0, neutral: 0, relegation: 1 }
                        }
                    }
                }
            })
        }),
        encodeURIComponent,
        window: { setTimeout() {} }
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(bar.children.map(segment => segment.className), [
        'zone-probability-segment zone-probability-segment--quarterfinal',
        'zone-probability-segment zone-probability-segment--relegation'
    ]);
    assert.deepEqual(values.children.map(value => value.textContent), [
        '80%', '20%'
    ]);
});

test('probability loading error offers retry and renders results after retry succeeds', async () => {
    const loadingLabel = { textContent: '' };
    const loadingIndicator = {
        classList: {
            classes: new Set(),
            add(value) { this.classes.add(value); },
            remove(value) { this.classes.delete(value); }
        },
        children: [],
        querySelector(selector) {
            if (selector === '[data-zone-probability-loading-text]') return loadingLabel;
            if (selector === '[data-zone-probability-retry]') {
                return this.children.find(child => child.dataset?.zoneProbabilityRetry === 'true') || null;
            }
            return this.children.find(child => child.className === 'zone-prob-loading-track') || null;
        },
        appendChild(child) { this.children.push(child); },
        removeChild(child) { this.children = this.children.filter(item => item !== child); },
        remove() { this.removed = true; }
    };
    const bar = {
        children: [],
        setAttribute(name, value) { this[name] = value; },
        replaceChildren(...children) { this.children = children; }
    };
    const values = { children: [], replaceChildren(...children) { this.children = children; } };
    const row = {
        dataset: { zoneProbabilityGroup: 'default', zoneProbabilityTeam: '1' },
        querySelector(selector) {
            if (selector === '[data-zone-probability-bar]') return bar;
            if (selector === '[data-zone-probability-values]') return values;
            return null;
        }
    };
    const requests = [];
    const buttonElements = [];
    const document = {
        currentScript: { dataset: { jobId: 'test-job' } },
        querySelector: () => table,
        getElementById: () => ({ value: 'csrf-token' }),
        createElement(tagName) {
            const element = {
                tagName,
                style: {},
                attributes: {},
                dataset: {},
                classList: { add() {}, remove() {} },
                setAttribute(name, value) { this.attributes[name] = value; },
                appendChild(child) { this.children = [...(this.children || []), child]; },
                addEventListener(event, callback) { this.onClick = callback; }
            };
            if (tagName === 'button') buttonElements.push(element);
            return element;
        }
    };
    const table = {
        dataset: { quarterfinal: '4', playin: '4', relegation: '1' },
        querySelector(selector) {
            return selector === '[data-zone-probability-loading]' ? loadingIndicator : null;
        },
        querySelectorAll(selector) {
            if (selector === '[data-zone-probability-view-row]') return [row];
            if (selector === '[data-zone-probability-loading]') return [loadingIndicator];
            return [];
        }
    };

    const context = {
        document,
        encodeURIComponent,
        fetch: async (url, options = {}) => {
            requests.push({ url, options });
            if (options.method === 'POST') return { ok: true, status: 202, json: async () => ({ status: 'pending' }) };
            if (requests.filter(request => !request.options.method).length === 1) {
                return { ok: false, status: 500, json: async () => ({ error: 'failed' }) };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    status: 'complete',
                    zoneProbabilities: {
                        default: {
                            1: {
                                quarterfinal: 100,
                                playin: 0,
                                neutral: 0,
                                relegation: 0,
                                zoneSlots: { quarterfinal: 4, playin: 0, neutral: 0, relegation: 1 }
                            }
                        }
                    }
                })
            };
        },
        window: { setTimeout() {} }
    };
    vm.runInNewContext(script, context);
    await new Promise(resolve => setImmediate(resolve));

    assert.match(loadingLabel.textContent, /skončil.*chybou/i);
    assert.equal(buttonElements.length, 1);
    assert.match(buttonElements[0].textContent, /zkusit znovu/i);

    await buttonElements[0].onClick();

    assert.equal(requests[1].options.method, 'POST');
    assert.equal(requests[1].options.headers['X-CSRF-Token'], 'csrf-token');
    assert.match(requests[1].url, /\/retry$/);
    assert.equal(requests.length, 3);
    assert.equal(loadingIndicator.removed, true);
    assert.equal(buttonElements[0].disabled, true);
    assert.equal(values.children[0].textContent, '100%');
});