package prometheus

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/couchbase/datasource-gateway/internal/metrics"
)

const okBody = `{"status":"success","data":{"resultType":"matrix","result":[]}}`

// fastRetries shortens the backoff for the test.
func fastRetries(t *testing.T) {
	t.Helper()
	savedBase, savedMax := retryBaseDelay, retryMaxDelay
	retryBaseDelay, retryMaxDelay = time.Millisecond, 5*time.Millisecond
	t.Cleanup(func() { retryBaseDelay, retryMaxDelay = savedBase, savedMax })
}

// failingUpstream answers status to the first failures requests, then 200.
func failingUpstream(t *testing.T, status, failures int) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if int(hits.Add(1)) <= failures {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"status":"error","errorType":"too_many_requests","error":"too many outstanding requests"}`)
			return
		}
		_ = r.ParseForm()
		if r.Form.Get("query") == "" {
			t.Errorf("attempt %d reached the upstream without its query", hits.Load())
		}
		_, _ = io.WriteString(w, okBody)
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

func upstreamCount(result string) float64 {
	return testutil.ToFloat64(metrics.UpstreamRequests.WithLabelValues(backend, result))
}

// A 429 from Mimir's full queue is retried, re-sending the POSTed query, and every attempt is counted.
func TestClientRetriesA429(t *testing.T) {
	fastRetries(t)
	srv, hits := failingUpstream(t, http.StatusTooManyRequests, 2)
	tooMany, retries := upstreamCount("429"), testutil.ToFloat64(metrics.UpstreamRetries.WithLabelValues(backend))

	_, status, err := New(srv.URL, 0).QueryRange(context.Background(), "up", time.Unix(0, 0), time.Unix(60, 0), "15")
	if err != nil || status != http.StatusOK {
		t.Fatalf("QueryRange = (%d, %v), want 200", status, err)
	}
	if hits.Load() != 3 {
		t.Errorf("upstream hits = %d, want 3", hits.Load())
	}
	if got := upstreamCount("429") - tooMany; got != 2 {
		t.Errorf("429s counted = %v, want 2", got)
	}
	if got := testutil.ToFloat64(metrics.UpstreamRetries.WithLabelValues(backend)) - retries; got != 2 {
		t.Errorf("retries = %v, want 2", got)
	}
}

// The passthrough path retries too.
func TestProxyRetriesA503(t *testing.T) {
	fastRetries(t)
	srv, hits := failingUpstream(t, http.StatusServiceUnavailable, 1)

	rec := httptest.NewRecorder()
	New(srv.URL, 0).ReverseProxy().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/query?query=up", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if hits.Load() != 2 {
		t.Errorf("upstream hits = %d, want 2", hits.Load())
	}
}

func TestRetriesGiveUpAndRelayTheLastAnswer(t *testing.T) {
	fastRetries(t)
	srv, hits := failingUpstream(t, http.StatusTooManyRequests, 100)

	body, status, err := New(srv.URL, 0).Query(context.Background(), "up", time.Unix(0, 0))
	if err != nil || status != http.StatusTooManyRequests {
		t.Fatalf("Query = (%d, %v), want 429", status, err)
	}
	if len(body) == 0 {
		t.Error("the last 429's body was not relayed")
	}
	if int(hits.Load()) != maxRetries+1 {
		t.Errorf("upstream hits = %d, want %d", hits.Load(), maxRetries+1)
	}
}

func TestOtherFailuresAreNotRetried(t *testing.T) {
	fastRetries(t)
	srv, hits := failingUpstream(t, http.StatusInternalServerError, 100)

	if _, status, _ := New(srv.URL, 0).Query(context.Background(), "up", time.Unix(0, 0)); status != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", status)
	}
	if hits.Load() != 1 {
		t.Errorf("upstream hits = %d, want 1", hits.Load())
	}
}

// A retry that would outlast the request's deadline is not attempted; the
// 429 is returned straight away instead.
func TestRetryStaysWithinTheDeadline(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, status, err := New(srv.URL, 0).Query(ctx, "up", time.Unix(0, 0))
	if err != nil || status != http.StatusTooManyRequests {
		t.Fatalf("Query = (%d, %v), want 429", status, err)
	}
	if hits.Load() != 1 {
		t.Errorf("upstream hits = %d, want 1", hits.Load())
	}
	if took := time.Since(started); took > 250*time.Millisecond {
		t.Errorf("took %v; the gateway waited for a retry it could not make", took)
	}
}

func TestRetryDelayHonoursRetryAfterUpToTheCap(t *testing.T) {
	if got := retryDelay(0, "1"); got != time.Second {
		t.Errorf("Retry-After 1 = %v, want 1s", got)
	}
	if got := retryDelay(0, "120"); got != retryMaxDelay {
		t.Errorf("Retry-After 120 = %v, want the %v cap", got, retryMaxDelay)
	}
	date := func(d time.Duration) string { return time.Now().Add(d).UTC().Format(http.TimeFormat) }
	if got := retryDelay(0, date(time.Second)); got <= 0 || got > time.Second {
		t.Errorf("Retry-After a date 1s ahead = %v, want within (0, 1s]", got)
	}
	if got := retryDelay(0, date(time.Hour)); got != retryMaxDelay {
		t.Errorf("Retry-After a date 1h ahead = %v, want the %v cap", got, retryMaxDelay)
	}
	if got := retryDelay(0, date(-time.Hour)); got != 0 {
		t.Errorf("Retry-After a past date = %v, want 0", got)
	}
	for n := range 6 {
		ceiling := min(retryBaseDelay<<n, retryMaxDelay)
		if got := retryDelay(n, ""); got < ceiling/2 || got > ceiling {
			t.Errorf("retry %d waits %v, want within [%v, %v]", n, got, ceiling/2, ceiling)
		}
	}
}

// A client that goes away while the gateway backs off is not retried, so the
// retry is not counted.
func TestBackoffCancelledByTheClientIsNotARetry(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Retry-After", "2")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()
	retries := testutil.ToFloat64(metrics.UpstreamRetries.WithLabelValues(backend))

	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	if _, _, err := New(srv.URL, 0).Query(ctx, "up", time.Unix(0, 0)); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if hits.Load() != 1 {
		t.Errorf("upstream hits = %d, want 1", hits.Load())
	}
	if got := testutil.ToFloat64(metrics.UpstreamRetries.WithLabelValues(backend)) - retries; got != 0 {
		t.Errorf("retries = %v, want 0 for a backoff the client cancelled", got)
	}
}

// A retry is counted when it is sent, not when it starts waiting: one the
// client cancels while every slot is taken never reaches the upstream.
func TestRetryWaitingForASlotIsNotCounted(t *testing.T) {
	release := make(chan struct{})
	holding := make(chan struct{})
	first := make(chan struct{})
	var aHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("query") == "a" {
			if aHits.Add(1) == 1 {
				close(first)
			}
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		close(holding)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)
	retries := testutil.ToFloat64(metrics.UpstreamRetries.WithLabelValues(backend))
	c := New(srv.URL, 1)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, _, err := c.Query(ctx, "a", time.Unix(0, 0))
		done <- err
	}()
	<-first
	// "b" takes the only slot while "a" backs off for a second.
	go func() { _, _, _ = c.Query(context.Background(), "b", time.Unix(0, 0)) }()
	<-holding
	time.AfterFunc(1500*time.Millisecond, cancel)

	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if aHits.Load() != 1 {
		t.Errorf("upstream hits for the retried query = %d, want 1", aHits.Load())
	}
	if got := testutil.ToFloat64(metrics.UpstreamRetries.WithLabelValues(backend)) - retries; got != 0 {
		t.Errorf("retries = %v, want 0 for a retry that never got a slot", got)
	}
}

// A proxied response that stalls after its headers frees its slot at the
// request deadline, so later requests still reach the upstream.
func TestStalledResponseBodyFreesItsSlotAtTheDeadline(t *testing.T) {
	saved := upstreamRequestTimeout
	upstreamRequestTimeout = 200 * time.Millisecond
	defer func() { upstreamRequestTimeout = saved }()

	release := make(chan struct{})
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			_, _ = io.WriteString(w, `{"status":"success",`)
			w.(http.Flusher).Flush()
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		_, _ = io.WriteString(w, okBody)
	}))
	defer upstream.Close()
	defer close(release)
	gateway := httptest.NewServer(New(upstream.URL, 1).ReverseProxy())
	defer gateway.Close()

	get := func() (int, error) {
		resp, err := http.Get(gateway.URL + "/api/v1/query?query=up")
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		if _, err := io.ReadAll(resp.Body); err != nil {
			return resp.StatusCode, err
		}
		return resp.StatusCode, nil
	}
	if _, err := get(); err == nil {
		t.Error("the stalled response arrived whole; want it cut off at the deadline")
	}
	if status, err := get(); err != nil || status != http.StatusOK {
		t.Errorf("request after the stalled one = (%d, %v), want 200", status, err)
	}
}

// A 429 whose body stalls after the headers must not hold up the retry, or
// its concurrency slot, until the body ends.
func TestStalledRetryableBodyDoesNotBlockTheRetry(t *testing.T) {
	fastRetries(t)
	release := make(chan struct{})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"status":"error"`)
			w.(http.Flusher).Flush()
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		_, _ = io.WriteString(w, okBody)
	}))
	defer srv.Close()
	defer close(release)

	done := make(chan int, 1)
	go func() {
		_, status, _ := New(srv.URL, 1).Query(context.Background(), "up", time.Unix(0, 0))
		done <- status
	}()
	select {
	case status := <-done:
		if status != http.StatusOK {
			t.Errorf("status = %d, want 200 from the retry", status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the retry waited on the stalled 429 body")
	}
}

// No more than maxConcurrent requests reach the upstream at once; the rest
// wait their turn and still succeed.
func TestConcurrentRequestsAreCapped(t *testing.T) {
	var current, peak atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := current.Add(1)
		defer current.Add(-1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		time.Sleep(30 * time.Millisecond)
		_, _ = io.WriteString(w, okBody)
	}))
	defer srv.Close()

	c := New(srv.URL, 2)
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if _, status, err := c.Query(context.Background(), "up", time.Unix(0, 0)); err != nil || status != http.StatusOK {
				t.Errorf("Query = (%d, %v), want 200", status, err)
			}
		})
	}
	wg.Wait()
	if got := peak.Load(); got != 2 {
		t.Errorf("peak concurrent upstream requests = %d, want 2", got)
	}
}

// The reverse proxy streams the body after RoundTrip returns, so a slot is only freed once the body is closed.
func TestSlotIsHeldUntilTheBodyIsClosed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, okBody)
	}))
	defer srv.Close()
	lt := &limitedTransport{next: http.DefaultTransport, slots: make(chan struct{}, 1)}
	get := func(ctx context.Context) (*http.Response, error) {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
		return lt.RoundTrip(req)
	}

	first, err := get(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := get(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second request with the slot taken: err = %v, want a deadline error", err)
	}
	_ = first.Body.Close()
	second, err := get(context.Background())
	if err != nil {
		t.Fatalf("request after the body was closed: %v", err)
	}
	_ = second.Body.Close()
}

// A request whose client goes away is counted as canceled, not as an
// upstream error, and the proxy records 499 rather than 502.
func TestCancelledRequestIsNotAnUpstreamError(t *testing.T) {
	arrived := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		close(arrived)
		<-release
	}))
	defer srv.Close()
	defer close(release)
	canceledBefore, errorsBefore := upstreamCount("canceled"), upstreamCount("error")

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-arrived
		cancel()
	}()
	rec := httptest.NewRecorder()
	New(srv.URL, 0).ReverseProxy().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/query?query=up", nil).WithContext(ctx))

	if rec.Code != metrics.StatusClientClosedRequest {
		t.Errorf("status = %d, want %d", rec.Code, metrics.StatusClientClosedRequest)
	}
	if got := upstreamCount("canceled") - canceledBefore; got != 1 {
		t.Errorf("canceled = %v, want 1", got)
	}
	if got := upstreamCount("error") - errorsBefore; got != 0 {
		t.Errorf("error = %v, want 0", got)
	}
}
