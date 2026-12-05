import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const active = new AsyncLocalStorage();
const requests = new WeakMap();
const networkStages = new Map([
  ['ENOTFOUND', 'dns'], ['EAI_AGAIN', 'dns'],
  ['ECONNREFUSED', 'connect'], ['ENETUNREACH', 'connect'], ['EHOSTUNREACH', 'connect'],
  ['UND_ERR_CONNECT_TIMEOUT', 'connect'],
  ['CERT_HAS_EXPIRED', 'tls'], ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'], ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'tls'],
  ['ECONNRESET', 'transport'], ['EPIPE', 'transport'], ['ETIMEDOUT', 'transport'], ['UND_ERR_SOCKET', 'transport'],
  ['UND_ERR_HEADERS_TIMEOUT', 'response_headers'], ['UND_ERR_BODY_TIMEOUT', 'response_body'],
]);

// Correlate request-scoped events by identity. Pool-wide connection events can describe another upload.
channel('undici:request:create').subscribe(({ request }) => {
  const trace = active.getStore();
  if (trace && request && request.method === 'POST' &&
      request.origin === 'https://api.imgbb.com' && request.path?.startsWith('/1/upload?')) {
    requests.set(request, trace);
  }
});

channel('undici:client:sendHeaders').subscribe(({ request, socket }) => {
  requests.get(request)?.mark('connection_ready', { tls: socket?.encrypted === true });
});

channel('undici:request:bodySent').subscribe(({ request }) => {
  requests.get(request)?.mark('request_body_sent');
});

export function traceImgBB(purpose) {
  const requestId = randomUUID();
  const started = performance.now();
  const milestones = new Set();
  let finished = false;

  function log(event, details) {
    try {
      console.info(JSON.stringify({
        event: 'imgbb_provider', timestamp: new Date().toISOString(), requestId, purpose, stage: event,
        elapsedMs: Math.round(performance.now() - started), ...details,
      }));
    } catch {
      // Diagnostics must not interfere with the upload or a diagnostics_channel subscriber.
    }
  }

  const trace = {
    mark(event, details) {
      if (finished || milestones.has(event)) return;
      milestones.add(event);
      log(event, details);
    },
    run(fetch) {
      return active.run(trace, fetch);
    },
    finish(outcome, phase, error) {
      if (finished) return;
      finished = true;
      const networkStage = phase === 'exchange' ? networkStages.get(error?.cause?.code ?? error?.code) : undefined;
      log('finished', {
        outcome, phase, ...(networkStage && { networkStage }),
        connectionObserved: milestones.has('connection_ready'),
        requestBodySentObserved: milestones.has('request_body_sent'),
        responseHeadersObserved: milestones.has('response_headers'),
        responseBodyCompleted: milestones.has('response_body_completed'),
      });
    },
  };
  trace.mark('request_start');
  return trace;
}
