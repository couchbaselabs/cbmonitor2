package prometheus

import (
	"context"
	"errors"
	"io"
	"math/rand/v2"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/couchbase/datasource-gateway/internal/logger"
	"github.com/couchbase/datasource-gateway/internal/metrics"
)

// backend is the backend label of the upstream metrics and logs.
const backend = "mimir"

// Retry policy for an upstream 429 or 503. Mimir answers 429 when a tenant's query
// queue is full, which a compare page's burst of panel queries can do; the queue drains
// within a second or two. At most maxRetries more attempts are made, with jittered
// exponential backoff from retryBaseDelay, each wait capped at retryMaxDelay
// (a Retry-After header is honoured up to the same cap).
var (
	maxRetries     = 3
	retryBaseDelay = 200 * time.Millisecond
	retryMaxDelay  = 2 * time.Second
)

// upstreamTransport builds the chain every upstream request goes through, outermost first:
// retry, then the concurrency limit, then counting. Each attempt waits for its own slot
// and is counted, and a request backing off between attempts holds no slot.
func upstreamTransport(next http.RoundTripper, maxConcurrent int) http.RoundTripper {
	var rt http.RoundTripper = countedTransport{next: next}
	if maxConcurrent > 0 {
		rt = &limitedTransport{next: rt, slots: make(chan struct{}, maxConcurrent)}
	}
	return retryTransport{next: rt}
}

// countedTransport records every request to the upstream, whether proxied or
// issued by the client, including those that fail without a response: the proxy turns
// those into 502s, so this is what separates a slow upstream from a slow gateway.
// A request its caller cancelled counts as canceled, not as an upstream error. A
// retry is counted here too, so only one that is actually sent is counted.
type countedTransport struct{ next http.RoundTripper }

func (t countedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if isRetry(req.Context()) {
		metrics.UpstreamRetries.WithLabelValues(backend).Inc()
	}
	start := time.Now()
	resp, err := t.next.RoundTrip(req)
	result := metrics.ResultCanceled
	switch {
	case err == nil:
		result = metrics.ResultForStatus(resp.StatusCode)
	case !canceled(req):
		result = metrics.ResultError
	}
	metrics.ObserveUpstream(backend, result, time.Since(start))
	return resp, err
}

// limitedTransport caps the requests in flight to the upstream, so one page's
// burst of panel queries cannot fill the upstream's per-tenant queue. A slot is
// held until the response body is closed, since the reverse proxy streams the body
// after RoundTrip returns. A request waits for a slot until its context ends.
type limitedTransport struct {
	next  http.RoundTripper
	slots chan struct{}
}

func (t *limitedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	select {
	case t.slots <- struct{}{}:
	default:
		waiting := metrics.UpstreamWaiting.WithLabelValues(backend)
		waiting.Inc()
		select {
		case t.slots <- struct{}{}:
			waiting.Dec()
		case <-req.Context().Done():
			waiting.Dec()
			return nil, req.Context().Err()
		}
	}
	inFlight := metrics.UpstreamInFlight.WithLabelValues(backend)
	inFlight.Inc()
	release := sync.OnceFunc(func() {
		inFlight.Dec()
		<-t.slots
	})

	resp, err := t.next.RoundTrip(req)
	if err != nil {
		release()
		return nil, err
	}
	resp.Body = &releasingBody{ReadCloser: resp.Body, release: release}
	return resp, nil
}

// releasingBody frees its concurrency slot when the body is closed.
type releasingBody struct {
	io.ReadCloser
	release func()
}

func (b *releasingBody) Close() error {
	err := b.ReadCloser.Close()
	b.release()
	return err
}

// retryTransport sends a request again when the upstream answers 429 or 503,
// within the request's deadline, and logs the requests that still fail.
type retryTransport struct{ next http.RoundTripper }

func (t retryTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	start := time.Now()
	attempt := req
	for n := 0; ; n++ {
		resp, err := t.next.RoundTrip(attempt)
		if err != nil || !retryable(resp.StatusCode) || n == maxRetries || !rewindable(req) {
			logFailure(req, resp, err, n+1, time.Since(start))
			return resp, err
		}
		wait := retryDelay(n, resp.Header.Get("Retry-After"))
		if deadline, ok := req.Context().Deadline(); ok && time.Until(deadline) < wait {
			logFailure(req, resp, nil, n+1, time.Since(start))
			return resp, nil
		}
		// Closed unread: draining it for connection reuse would wait on an
		// upstream that stalls mid-body, holding the concurrency slot meanwhile.
		_ = resp.Body.Close()

		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-req.Context().Done():
			timer.Stop()
			return nil, req.Context().Err()
		}
		if attempt, err = rewind(req); err != nil {
			return nil, err
		}
		// Counted by countedTransport once the attempt has a slot and is sent.
		attempt = attempt.WithContext(context.WithValue(attempt.Context(), retryKey{}, true))
	}
}

// retryKey marks a request context as a retry of an earlier attempt.
type retryKey struct{}

func isRetry(ctx context.Context) bool {
	retry, _ := ctx.Value(retryKey{}).(bool)
	return retry
}

func retryable(status int) bool {
	return status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable
}

// rewindable reports whether the request's body can be sent again.
func rewindable(req *http.Request) bool {
	return req.Body == nil || req.Body == http.NoBody || req.GetBody != nil
}

// rewind returns a copy of req with a fresh body for the next attempt.
func rewind(req *http.Request) (*http.Request, error) {
	if req.Body == nil || req.Body == http.NoBody {
		return req, nil
	}
	body, err := req.GetBody()
	if err != nil {
		return nil, err
	}
	next := req.Clone(req.Context())
	next.Body = body
	return next, nil
}

// retryDelay is the wait before retry n+1: the upstream's Retry-After, given
// as seconds or as an HTTP date, else exponential backoff with jitter over the
// upper half of the interval, so a burst of rejected requests does not come
// back in step. Either way it is capped at retryMaxDelay.
func retryDelay(n int, retryAfter string) time.Duration {
	if secs, err := strconv.Atoi(retryAfter); err == nil && secs >= 0 {
		return min(time.Duration(secs)*time.Second, retryMaxDelay)
	}
	if at, err := http.ParseTime(retryAfter); err == nil {
		return min(max(time.Until(at), 0), retryMaxDelay)
	}
	d := min(retryBaseDelay<<n, retryMaxDelay)
	half := d / 2
	return half + rand.N(half+1)
}

// logFailure logs an upstream request that the caller gets back as failed: a 429 or
// a 5xx after any retries, or no response at all. A request its caller cancelled is not
// a failure. The query text stays out of the log; the path names the endpoint.
func logFailure(req *http.Request, resp *http.Response, err error, attempts int, took time.Duration) {
	switch {
	case err != nil:
		if canceled(req) {
			return
		}
		logger.Warn("Upstream request failed",
			"route", req.URL.Path, "backend", backend, "error", err,
			"attempts", attempts, "duration", took)
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		logger.Warn("Upstream request failed",
			"route", req.URL.Path, "backend", backend, "status", resp.StatusCode,
			"attempts", attempts, "duration", took)
	}
}

// canceled reports whether the request's caller cancelled it. A deadline that
// ran out is the upstream being slow, so it is not a cancellation.
func canceled(req *http.Request) bool {
	return errors.Is(req.Context().Err(), context.Canceled)
}
