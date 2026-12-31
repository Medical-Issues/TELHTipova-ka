const TIME_ZONE = 'Europe/Prague';

const pragueDateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
});

function getPragueDateTimeParts(date) {
    const parts = Object.fromEntries(
        pragueDateTimeFormatter.formatToParts(date)
            .filter(part => part.type !== 'literal')
            .map(part => [part.type, Number(part.value)])
    );
    return {
        year: parts.year,
        month: parts.month,
        day: parts.day,
        hour: parts.hour,
        minute: parts.minute
    };
}

function matchesDateTimeParts(actual, expected) {
    return actual.year === expected.year
        && actual.month === expected.month
        && actual.day === expected.day
        && actual.hour === expected.hour
        && actual.minute === expected.minute;
}

function parsePragueDateTimeLocal(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
        throw new Error('Zadejte platné datum a čas.');
    }

    const [datePart, timePart] = value.split('T');
    const [year, month, day] = datePart.split('-').map(Number);
    const [hour, minute] = timePart.split(':').map(Number);
    const expected = { year, month, day, hour, minute };
    const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute);
    const normalized = new Date(wallClockAsUtc);
    const normalizedParts = {
        year: normalized.getUTCFullYear(),
        month: normalized.getUTCMonth() + 1,
        day: normalized.getUTCDate(),
        hour: normalized.getUTCHours(),
        minute: normalized.getUTCMinutes()
    };

    if (!matchesDateTimeParts(normalizedParts, expected)) {
        throw new Error('Zadejte platné datum a čas.');
    }

    let timestamp = wallClockAsUtc;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const actual = getPragueDateTimeParts(new Date(timestamp));
        const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute);
        timestamp += wallClockAsUtc - actualAsUtc;
    }

    const result = new Date(timestamp);
    if (!matchesDateTimeParts(getPragueDateTimeParts(result), expected)) {
        throw new Error('Zadaný čas v Praze neexistuje kvůli změně času.');
    }
    return result;
}

function formatPragueDateTimeLocal(value) {
    if (!value) return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = getPragueDateTimeParts(date);
    const pad = number => String(number).padStart(2, '0');
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

module.exports = {
    formatPragueDateTimeLocal,
    parsePragueDateTimeLocal
};