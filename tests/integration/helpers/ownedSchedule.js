import { setTimeout as sleep } from "node:timers/promises";
import schedule from "node-schedule";

let ownedJobs;

const remember = (job) => {
    if (job) ownedJobs?.add(job);
    return job;
};

// Only the test preload's timer.js resolution uses this facade. Keep the
// real jobs, callbacks and registry, without instrumenting other consumers.
export default {
    ...schedule,
    scheduleJob: (...args) => remember(schedule.scheduleJob(...args)),
    Job: new Proxy(schedule.Job, {
        construct: (target, args, newTarget) => remember(Reflect.construct(target, args, newTarget))
    })
};

// The integration harness boots once per isolated test process. Keep its
// retired handles too: cancel() removes jobs from the registry before an
// already started async invocation finishes.
export const trackTimerJobs = () => {
    const jobs = new Set();
    ownedJobs = jobs;
    const pending = () => [...jobs].filter(job => job.running > 0);

    return {
        pending,
        drain: async () => {
            while (pending().length) await sleep(25);
            ownedJobs = undefined;
            jobs.clear();
        }
    };
};
