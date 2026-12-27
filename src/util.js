// Small helpers shared by the deletion modules.
export function checkpoint(signal) {
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
}

export function sleep(ms, signal) {
  checkpoint(signal);
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('Stopped', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
