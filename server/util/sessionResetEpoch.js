import { randomUUID } from "node:crypto";
import config from "../models/Config.js";

// Process-local tokens stay in memory. This non-secret marker is different:
// the recovery CLI and all servers using the same database must observe it.
export const SESSION_RESET_EPOCH_KEY = "_sessionResetEpoch";

export const readSessionResetEpoch = async () =>
    (await config.findByPk(SESSION_RESET_EPOCH_KEY, {attributes: ["value"], raw: true}))?.value ?? null;

// Keep the password and this marker in one commit (including rollback).
export const rotateSessionResetEpoch = (transaction) =>
    config.upsert({key: SESSION_RESET_EPOCH_KEY, value: randomUUID()}, {transaction});
