const { collectDeletionPlan, validateListing } = require("./file-filter");
const { normalizeServerPath } = require("./server-path");

function safeText(value, secrets, limit = 500) {
  let text = String(value);
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join("[redacted]");
  }
  // Error details can echo credentials or signed URLs. Never log request
  // configs, response headers, full response objects or arbitrary HTML bodies.
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, "$1 [redacted]")
    .replace(/\b(token|api[-_]?key|authorization|password|signature)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;"'<>]+)/gi, "$1=[redacted]");
  text = text.replace(/[\x00-\x1f\x7f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function apiDetails(error, secrets) {
  const data = error.response?.data;
  const details = Array.isArray(data?.errors)
    ? data.errors.slice(0, 3).map((item) =>
      [item?.code, item?.detail].filter((value) => typeof value === "string")
        .map((value) => safeText(value, secrets, 200)).join(": ")).filter(Boolean)
    : [data?.error, data?.message].filter((value) => typeof value === "string")
      .map((value) => safeText(value, secrets, 200));
  return details.length ? details.join("; ") : safeText(error.message || "No API error details provided", secrets);
}

async function deleteAllFilesInDirectory({
  api, logger, serverId, targetPath, filesType = "blacklist", filesList = [],
  deleteBatchSize = 0, secrets = [], dryRun = false, beforeDelete,
}) {
  if (!Number.isSafeInteger(deleteBatchSize) || deleteBatchSize < 0) {
    throw new Error("delete-batch-size must be a nonnegative integer (0 keeps one batch per directory)");
  }
  const target = normalizeServerPath(targetPath);
  const endpointRoot = `/api/client/servers/${encodeURIComponent(serverId)}/files`;
  const safe = (value, limit) => safeText(value, secrets, limit);
  const describe = ({ operation, method, endpoint, directory, files }) => {
    const names = files?.slice(0, 10).map((name) => safe(name, 80));
    const summary = names ? `${JSON.stringify(names)}${files.length > names.length ? ` (+${files.length - names.length} more)` : ""}` : "n/a";
    return `${operation}: ${method} ${safe(endpoint)}; target=${JSON.stringify(safe(target))}; ` +
      `directory=${JSON.stringify(safe(directory))}; batch_count=${files?.length ?? 0}; files=${summary}`;
  };

  async function request(context, operation) {
    const description = describe(context);
    let status;
    if (context.operation === "delete") logger.info(`Cleanup ${description}`);
    else logger.debug(`Cleanup ${description}`);
    try {
      const response = await operation();
      status = response.status;
      if (context.operation === "listing") {
        const items = Array.isArray(response.data) ? response.data : response.data?.data;
        return validateListing(items, context.directory);
      }
      if (response.status !== 204) throw new Error("Expected HTTP 204 confirming deletion");
    } catch (error) {
      const failureStatus = error.response?.status ?? status ?? "unavailable";
      const safety = context.operation === "delete"
        ? "Batch may have been partially deleted; it was not retried. Cleanup incomplete; deployment stopped."
        : "Cleanup planning stopped before any deletions; upload stopped.";
      throw new Error(`Cleanup ${description} failed; HTTP status=${failureStatus}; details=${apiDetails(error, secrets)}. ${safety}`);
    }
  }

  logger.info(`${dryRun ? "Planning cleanup (dry-run)" : "Deleting files"} in ${safe(targetPath)} on server ${safe(serverId)} with ${safe(filesType)} mode`);
  // Finish all listing, schema validation and whitelist checks before the
  // first mutation. Failed listing must never become an empty directory.
  const started = Date.now();
  let listings = 0;
  let deleted = 0;
  let batches = 0;
  async function read(directory) {
    for (let attempt = 0; ; attempt++) {
      listings++;
      try {
        return await api.get(`${endpointRoot}/list`, { params: { directory } });
      } catch (error) {
        const status = error.response?.status;
        if (attempt >= 2 || ![429, 500, 502, 503, 504].includes(status)) throw error;
        const header = error.response.headers?.["retry-after"];
        const delay = Math.max(500 * 2 ** attempt, Number(header || 0) * 1000);
        if (!Number.isFinite(delay) || delay > 30000) throw error;
        logger.info(`Listing HTTP ${status}, retrying in ${delay}ms`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  const operations = await collectDeletionPlan((directory) => request({
    operation: "listing", method: "GET", endpoint: `${endpointRoot}/list`, directory,
  }, () => read(directory)), target, filesType, filesList);

  const planned = Date.now();
  if (!dryRun) await beforeDelete?.();
  let failure;
  async function remove({ root, files }) {
    const size = deleteBatchSize || files.length;
    for (let offset = 0; offset < files.length; offset += size) {
      if (failure) return;
      const batch = files.slice(offset, offset + size);
      if (dryRun) {
        logger.info(`Dry-run planned ${describe({ operation: "delete", method: "POST", endpoint: `${endpointRoot}/delete`, directory: root, files: batch })}`);
        for (let index = 0; index < batch.length; index += 10) {
          logger.info(`Dry-run files: directory=${JSON.stringify(safe(root))}; files=${JSON.stringify(batch.slice(index, index + 10).map((name) => safe(name, 256)))}`);
        }
        continue;
      }
      await request({
        operation: "delete", method: "POST", endpoint: `${endpointRoot}/delete`, directory: root, files: batch,
      }, () => api.post(`${endpointRoot}/delete`, { root, files: batch }));
      deleted += batch.length;
      batches++;
      logger.info(`Deleted ${batch.length} items from ${safe(root)}`);
    }
  }
  // Finish deeper directories before starting any parent batch.
  const levels = new Map();
  for (const operation of operations) {
    const depth = operation.root.split("/").filter(Boolean).length;
    if (!levels.has(depth)) levels.set(depth, []);
    levels.get(depth).push(operation);
  }
  for (const depth of [...levels.keys()].sort((a, b) => b - a)) {
    const queue = levels.get(depth).values();
    async function worker() {
      try {
        for (const operation of queue) {
          if (failure) return;
          await remove(operation);
        }
      } catch (error) {
        failure ??= error;
      }
    }
    await Promise.all(Array.from({ length: dryRun ? 1 : 3 }, worker));
    if (failure) throw failure;
  }
  logger.info(`Cleanup scan_ms=${planned - started} cleanup_ms=${Date.now() - planned} listings=${listings} batches=${batches} deleted=${deleted}`);
  if (!operations.length) logger.info(`No files to delete after applying ${safe(filesType)} filter`);
}

module.exports = { deleteAllFilesInDirectory, apiDetails };
