package prometheus

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/couchbase/datasource-gateway/internal/metrics"
)

// TestReverseProxyForwardsToUpstream verifies the /api/v1 surface forwards
// requests to the upstream Prometheus, preserving the path (joined onto the
// upstream's prefix) and query, and relaying the response.
func TestReverseProxyForwardsToUpstream(t *testing.T) {
	var gotPath, gotQuery string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"scalar","result":[1700000000,"1"]}}`)
	}))
	defer upstream.Close()

	// Upstream behind a /prometheus prefix, mimicking Mimir.
	c := New(upstream.URL+"/prometheus", 0)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/query?query=1", nil)
	rec := httptest.NewRecorder()
	c.ReverseProxy().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if want := "/prometheus/api/v1/query"; gotPath != want {
		t.Errorf("upstream path = %q, want %q", gotPath, want)
	}
	if !strings.Contains(gotQuery, "query=1") {
		t.Errorf("upstream query = %q, want it to contain query=1", gotQuery)
	}
	var resp map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if resp["status"] != "success" {
		t.Errorf("relayed status = %v, want success", resp["status"])
	}
}

// TestReverseProxyUpstreamDownReturnsPromError verifies that an unreachable
// upstream produces a Prometheus error envelope (not plain text), so Grafana's
// Prometheus datasource gets a parseable response.
func TestReverseProxyUpstreamDownReturnsPromError(t *testing.T) {
	c := New("http://127.0.0.1:0/prometheus", 0) // unroutable

	req := httptest.NewRequest(http.MethodGet, "/api/v1/query?query=1", nil)
	rec := httptest.NewRecorder()
	c.ReverseProxy().ServeHTTP(rec, req)

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rec.Code)
	}
	var resp map[string]string
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode body: %v", err)
	}
	if resp["status"] != "error" {
		t.Errorf("status = %q, want error", resp["status"])
	}
}

// An upstream URL is logged at startup and echoed by /healthz, so embedded
// basic-auth credentials must not survive into either.
func TestRedactURL(t *testing.T) {
	cases := map[string]string{
		"http://user:pass@mimir:9009/prometheus": "http://xxxxx@mimir:9009/prometheus",
		"http://mimir:9009/prometheus":           "http://mimir:9009/prometheus",
		"":                                       "",
	}
	for in, want := range cases {
		if got := RedactURL(in); got != want {
			t.Errorf("RedactURL(%q) = %q, want %q", in, got, want)
		}
	}
	if got := RedactURL("http://user:pass@mimir:9009"); strings.Contains(got, "pass") {
		t.Errorf("password survived redaction: %q", got)
	}
}

// Client.URL is the value that reaches logs and /healthz.
func TestClientURLIsRedacted(t *testing.T) {
	c := New("http://user:pass@mimir:9009/prometheus", 0)
	if strings.Contains(c.URL(), "pass") {
		t.Errorf("Client.URL leaked credentials: %q", c.URL())
	}
}

// TestReverseProxySendsEmbeddedCredentials verifies that userinfo embedded in
// the upstream URL reaches the upstream as basic auth on the passthrough path,
// matching what the HTTP client does for QueryRange and Reachable.
func TestReverseProxySendsEmbeddedCredentials(t *testing.T) {
	var gotUser, gotPass string
	var gotOK bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUser, gotPass, gotOK = r.BasicAuth()
		_, _ = io.WriteString(w, `{"status":"success"}`)
	}))
	defer upstream.Close()

	withCreds := strings.Replace(upstream.URL, "http://", "http://mimir:s3cret@", 1)
	c := New(withCreds+"/prometheus", 0)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/query?query=1", nil)
	rec := httptest.NewRecorder()
	c.ReverseProxy().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if !gotOK || gotUser != "mimir" || gotPass != "s3cret" {
		t.Errorf("upstream basic auth = (%q, %q, %v), want (mimir, s3cret, true)", gotUser, gotPass, gotOK)
	}
}

// The passthrough proxy drives the transport directly, outside the client's
// overall timeout, so an upstream that never answers must still be cut off.
func TestReverseProxyGivesUpOnAnUnresponsiveUpstream(t *testing.T) {
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer upstream.Close()
	defer close(release)

	saved := upstreamResponseTimeout
	upstreamResponseTimeout = 50 * time.Millisecond
	defer func() { upstreamResponseTimeout = saved }()
	c := New(upstream.URL, 0)

	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		c.ReverseProxy().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/query?query=1", nil))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the proxy waited on an upstream that never answered")
	}
	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", rec.Code)
	}
}

// Upstream traffic is counted by result, including requests that fail
// without a response (which the proxy turns into 502s); the health probe is
// not traffic and is left out.
func TestUpstreamRequestsAreCountedByResult(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("query") == "bad" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"scalar","result":[0,"1"]}}`)
	}))
	defer upstream.Close()
	count := func(result string) float64 {
		return testutil.ToFloat64(metrics.UpstreamRequests.WithLabelValues("mimir", result))
	}
	ok, bad, failed := count("ok"), count("4xx"), count("error")

	c := New(upstream.URL, 0)
	c.ReverseProxy().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/query?query=up", nil))
	c.ReverseProxy().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/query?query=bad", nil))
	if _, _, err := c.Query(context.Background(), "up", time.Now()); err != nil {
		t.Fatal(err)
	}
	if !c.Reachable(context.Background()) {
		t.Fatal("upstream should be reachable")
	}
	New("http://127.0.0.1:0", 0).ReverseProxy().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/query?query=up", nil))

	if got := count("ok") - ok; got != 2 {
		t.Errorf("ok = %v, want 2 (one proxied, one client query; not the health probe)", got)
	}
	if got := count("4xx") - bad; got != 1 {
		t.Errorf("4xx = %v, want 1", got)
	}
	if got := count("error") - failed; got != 1 {
		t.Errorf("error = %v, want 1 for the unreachable upstream", got)
	}
}
