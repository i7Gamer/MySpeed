// External edges only. The test exercises the real route/round, parser, SQLite
// write, per-target failure history and decision to notify (not network I/O).
export const probes = [];
export const events = [];
export const failingTargets = new Set();

export default async function probe(provider, serverId, _endpoint, _progress, target) {
    probes.push({targetId: target.id, serverId});
    if (failingTargets.has(target.id)) throw new Error("synthetic provider failure");
    return {type: "result", ping: {latency: 9, jitter: 2},
        download: {bandwidth: 12500000, elapsed: 6000}, upload: {bandwidth: 6250000, elapsed: 5000},
        server: {id: serverId == null ? 999 : Number(serverId), name: provider}, result: {id: "synthetic"}};
}

export {isShuttingDown} from "../../../server/util/speedtest.js";
export {watchedFailureStands} from "../../../server/tasks/integrations.js";
export const setState = () => {};
const collect = (name) => async (data) => { events.push({name, data}); };
export const sendRunning = collect("start");
export const sendFinished = collect("finished");
export const sendError = collect("error");
export const sendOutage = collect("outage");
export const sendRecovered = collect("recovered");
export const sendConnectionChanged = collect("changed");
export const sendRoundFinished = collect("round");
