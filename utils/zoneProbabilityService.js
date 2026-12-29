const crypto = require('crypto');
const path = require('path');
const { Worker } = require('worker_threads');

const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_JOBS = 50;
const MAX_MANUAL_RETRIES = 3;
const jobs = new Map();
let worker = null;

function pruneJobs() {
    const now = Date.now();
    for (const [jobId, job] of jobs) {
        if (job.status !== 'pending' && now - job.updatedAt > JOB_TTL_MS) {
            jobs.delete(jobId);
        }
    }

    while (jobs.size > MAX_JOBS) {
        const completedJobId = [...jobs].find(([, job]) => job.status !== 'pending')?.[0];
        if (!completedJobId) break;
        jobs.delete(completedJobId);
    }
}

function failPendingJobs(error) {
    for (const job of jobs.values()) {
        if (job.status !== 'pending') continue;
        job.status = 'failed';
        job.updatedAt = Date.now();
    }
    if (error) console.error('[ZoneProb] Worker selhal:', error.message);
}

function getWorker() {
    if (worker) return worker;

    const instance = new Worker(path.join(__dirname, 'zoneProbability.worker.js'));
    worker = instance;
    instance.unref();
    instance.on('message', message => {
        const job = jobs.get(message.jobId);
        if (!job || job.status !== 'pending') return;
        job.status = message.status;
        job.zoneProbabilities = message.zoneProbabilities || {};
        if (job.status === 'complete') job.groups = null;
        job.updatedAt = Date.now();
        if (message.error) console.error('[ZoneProb] Výpočet selhal:', message.error);
        pruneJobs();
    });
    instance.on('error', error => {
        if (worker === instance) worker = null;
        failPendingJobs(error);
    });
    instance.on('exit', code => {
        if (worker === instance) worker = null;
        if (code !== 0) failPendingJobs(new Error(`Worker skončil s kódem ${code}.`));
    });
    return instance;
}

function requestZoneProbabilityCalculation(groups) {
    if (!Array.isArray(groups) || groups.length === 0) {
        return { jobId: null, zoneProbabilities: {} };
    }

    const serializableGroups = JSON.parse(JSON.stringify(groups));
    const jobId = crypto.createHash('sha256')
        .update(JSON.stringify(serializableGroups))
        .digest('hex');
    const existingJob = jobs.get(jobId);
    if (existingJob) {
        if (existingJob.status !== 'failed') {
            return {
                jobId,
                zoneProbabilities: existingJob.status === 'complete' ? existingJob.zoneProbabilities : {}
            };
        }
        jobs.delete(jobId);
    }

    pruneJobs();
    jobs.set(jobId, {
        status: 'pending',
        updatedAt: Date.now(),
        zoneProbabilities: {},
        groups: serializableGroups,
        manualRetries: 0
    });
    try {
        getWorker().postMessage({ jobId, groups: serializableGroups });
    } catch (error) {
        const job = jobs.get(jobId);
        if (job) {
            job.status = 'failed';
            job.updatedAt = Date.now();
        }
        console.error('[ZoneProb] Výpočet se nepodařilo spustit:', error.message);
    }

    return { jobId, zoneProbabilities: {} };
}

function getZoneProbabilityJob(jobId) {
    pruneJobs();
    const job = jobs.get(jobId);
    if (!job) return null;
    return {
        status: job.status,
        ...(job.status === 'complete' ? { zoneProbabilities: job.zoneProbabilities } : {})
    };
}

function retryZoneProbabilityCalculation(jobId) {
    pruneJobs();
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'failed') return { status: job.status, canRetry: true };
    if (!Array.isArray(job.groups) || job.manualRetries >= MAX_MANUAL_RETRIES) {
        return { status: 'failed', canRetry: false };
    }

    job.status = 'pending';
    job.updatedAt = Date.now();
    job.manualRetries++;
    job.zoneProbabilities = {};
    try {
        getWorker().postMessage({ jobId, groups: job.groups });
    } catch (error) {
        job.status = 'failed';
        job.updatedAt = Date.now();
        console.error('[ZoneProb] Opakované spuštění výpočtu selhalo:', error.message);
    }

    return { status: job.status, canRetry: job.manualRetries < MAX_MANUAL_RETRIES };
}

module.exports = {
    requestZoneProbabilityCalculation,
    getZoneProbabilityJob,
    retryZoneProbabilityCalculation
};