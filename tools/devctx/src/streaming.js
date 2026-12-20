/** Progress is request-scoped; no unsolicited notifications or global transport. */
export const setServerForStreaming = () => {}; // legacy import compatibility

export const createProgressReporter = (operation, extra = null) => {
  const token = extra?._meta?.progressToken;
  let last = 0;
  let progress = 0;
  const send = (data, force = false) => {
    if (token === undefined || !extra?.sendNotification) return;
    if (!force && Date.now() - last < 100) return;
    last = Date.now();
    const message = [operation, data.phase, data.error].filter(Boolean).join(': ');
    try {
      Promise.resolve(extra.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: token, progress: ++progress, message },
      })).catch(() => {});
    } catch { /* telemetry must not break the operation */ }
  };
  return {
    report: data => send(data),
    complete: () => send({ phase: 'complete' }, true),
    error: error => send({ phase: 'error', error: error?.message ?? String(error) }, true),
  };
};

export const withProgress = async (operation, fn, progressFn) => {
  const progress = createProgressReporter(operation);
  try {
    const result = await fn(progress);
    progress.complete(progressFn?.(result));
    return result;
  } catch (error) {
    progress.error(error);
    throw error;
  }
};
