// Independent stale-while-revalidate background cache with single-flight deduplication.
export function createLastingCache(ttlMs, fetcher) {
  let hasValue = false;
  let value;
  let expiresAt = 0;
  let pending = null;

  function runFetch(now) {
    if (pending) return pending;
    pending = Promise.resolve()
      .then(() => fetcher())
      .then(result => {
        hasValue = true;
        value = result;
        expiresAt = Date.now() + ttlMs;
        return result;
      })
      .catch(error => {
        if (hasValue) {
          // Keep the last good value and push expiration forward to avoid retry storms.
          expiresAt = Math.max(now, Date.now()) + ttlMs;
          return value;
        }
        throw error;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  return {
    async get({ force = false } = {}) {
      const now = Date.now();
      if (!hasValue || force) {
        return runFetch(now);
      }
      if (now >= expiresAt) {
        // Serve the previous value immediately while refreshing once in the background.
        void runFetch(now).catch(() => {});
      }
      return value;
    },
    peek() {
      return {
        hasValue,
        value,
        stale: !hasValue || Date.now() >= expiresAt,
      };
    },
    invalidate() {
      expiresAt = 0;
    },
    clear() {
      hasValue = false;
      value = undefined;
      expiresAt = 0;
      pending = null;
    },
  };
}
