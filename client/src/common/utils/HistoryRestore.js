import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { v4 as newId } from "uuid";
import { getApiRoot, request } from "@/common/utils/RequestUtil";
import { basePath } from "@/common/utils/BasePath";
import { readStored, scopedStorageKey } from "@/common/utils/Storage";
import { historyRestoreStore } from "@/common/utils/HistoryRestoreStore";

const IMPORT_PATH = "/storage/tests/history/import";
const HEADER = "X-MySpeed-History-Import";
const SUPPORTED_STATES = new Set(["not-started", "running", "paused", "complete"]);

const readJson = async (response) => response?.json().catch(() => null);
const validCompletion = (receipt, total) =>
    receipt?.state === "complete" && receipt.total === total
    && Number.isSafeInteger(receipt.imported) && receipt.imported >= 0
    && Number.isSafeInteger(receipt.skipped) && receipt.skipped >= 0
    && receipt.imported + receipt.skipped === total;

/**
 * Keep an opaque operation ID and state per upload fingerprint and destination,
 * not the file itself. An acknowledged operation requires explicit confirmation
 * before it can be replaced with a new ID.
 */
export const restoreHistoryFile = async (data, node = readStored("currentNode") ?? null, confirmation, signal) => {
    if (!Array.isArray(data)) return {state: "rejected"};
    const encodedBody = JSON.stringify(data);
    // Web Crypto's digest is absent at ordinary LAN http:// origins, which
    // MySpeed supports. Hash the same bytes sent on the wire.
    const digest = bytesToHex(sha256(new TextEncoder().encode(encodedBody)));
    const key = scopedStorageKey(basePath, `historyImport:${getApiRoot(node)}:${digest}`);
    let attempt;
    try {
        // Claim before any network wait. A repeated upload requires the exact
        // receipt the operator reviewed; an ordinary picker can't grant it.
        attempt = await historyRestoreStore.claim(key, newId, confirmation);
    } catch {
        return {state: "storage-unavailable"};
    }
    if (attempt.state === "confirmation-required" || attempt.state === "confirmation-expired") return attempt;

    const {id} = attempt;
    const readStatus = async () => request(`${IMPORT_PATH}/${encodeURIComponent(id)}`, "GET", null, {}, {
        node, cache: "no-store"
    }).catch(() => null);
    const complete = async (receipt) => {
        try {
            await historyRestoreStore.acknowledge(key, id);
        } catch {
            // A confirmed commit stays confirmed if storage was revoked while
            // waiting for it. Do not replace or re-send the completed attempt.
        }
        return receipt;
    };
    const recover = async () => {
        const checkAgain = await readStatus();
        const recovered = checkAgain?.ok ? await readJson(checkAgain) : null;
        return validCompletion(recovered, data.length) ? complete(recovered) : {state: "unconfirmed"};
    };

    if (signal?.aborted) return {state: "cancelled"};
    const check = await readStatus();
    const existing = await readJson(check);
    // Avoid sending the file at all to a destination without receipts.
    if (check?.status === 404) return {state: "unsupported"};
    if (!check?.ok || !SUPPORTED_STATES.has(existing?.state)) return {state: "unconfirmed"};
    if (validCompletion(existing, data.length)) return complete(existing);
    if (existing.state === "running") return existing;

    try {
        // Another tab may have acknowledged this operation while our probe
        // was in flight. Or site storage may have become unavailable.
        if (!await historyRestoreStore.owns(key, id)) return recover();
    } catch {
        return {state: "storage-unavailable"};
    }

    // Leaving during the receipt probe must not start an upload. Once sent,
    // keep recording its outcome even if the dialog has since gone away.
    if (signal?.aborted) return {state: "cancelled"};

    // The destination could roll back after the probe. The old unkeyed
    // writer would ignore the header, so never send this file to its URL.
    const response = await request(IMPORT_PATH, "PUT", null, {[HEADER]: id}, {node, encodedBody}).catch(() => null);
    if (response?.status === 404) return {state: "unsupported"};
    const result = await readJson(response);
    if ((response?.ok || response?.status === 422) && validCompletion(result, data.length))
        return complete(result);
    if (response?.status >= 400 && response.status < 500) return {state: "rejected"};

    // A completed commit can arrive after the browser or parent proxy stopped
    // waiting for headers. Read status before showing a failure or re-uploading.
    return recover();
};
