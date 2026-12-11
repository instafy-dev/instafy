package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
)

// The errors Go's own resolver builds (net/dnsclient_unix.go) for a name
// server's answers. Each names the looked-up name and the name server, which a
// line must never show.
var (
	// SERVFAIL: "server misbehaving", marked temporary.
	dnsServerFailure = &net.DNSError{Err: "server misbehaving", Name: "flaky.example", Server: "192.0.2.53:53", IsTemporary: true}
	// REFUSED, NOTIMP and other error codes: "server misbehaving", not temporary.
	dnsRefused = &net.DNSError{Err: "server misbehaving", Name: "flaky.example", Server: "192.0.2.53:53"}
	// The name server could not be asked: a socket error, marked temporary.
	dnsUnreachable = &net.DNSError{Err: "read udp 192.0.2.10:41234->192.0.2.53:53: read: connection refused", Name: "flaky.example", Server: "192.0.2.53:53", IsTemporary: true}
	dnsTimeout     = &net.DNSError{Err: "i/o timeout", Name: "flaky.example", Server: "192.0.2.53:53", IsTimeout: true, IsTemporary: true}
	// NXDOMAIN, or no address of the asked type.
	dnsNotFound = &net.DNSError{Err: "no such host", Name: "flaky.example", Server: "192.0.2.53:53", IsNotFound: true}
	// An unusable answer, not temporary.
	dnsLameReferral = &net.DNSError{Err: "lame referral", Name: "flaky.example", Server: "192.0.2.53:53"}
)

// countingResolver counts lookups and answers lookup n (from 1) with lookup.
type countingResolver struct {
	lookups atomic.Int32
	lookup  func(ctx context.Context, n int32, host string) ([]netip.Addr, error)
}

func (resolver *countingResolver) LookupNetIP(ctx context.Context, _ string, host string) ([]netip.Addr, error) {
	return resolver.lookup(ctx, resolver.lookups.Add(1), host)
}

// answering answers lookup n with results[n-1], and with the last result after that.
func answering(results ...fakeResolver) *countingResolver {
	return &countingResolver{lookup: func(ctx context.Context, n int32, host string) ([]netip.Addr, error) {
		return results[min(int(n), len(results))-1].LookupNetIP(ctx, "ip", host)
	}}
}

func publicAddresses(count int) []netip.Addr {
	addresses := make([]netip.Addr, 0, count)
	for i := 1; i <= count; i++ {
		addresses = append(addresses, netip.AddrFrom4([4]byte{93, 184, 216, byte(i)}))
	}
	return addresses
}

// opens is a dial whose site takes the connection and reads until it closes.
func opens(context.Context, string, string) (net.Conn, error) {
	client, server := net.Pipe()
	go func() {
		_, _ = io.Copy(io.Discard, server)
		_ = server.Close()
	}()
	return client, nil
}

func neverDialed(t *testing.T) dialContextFunc {
	return func(context.Context, string, string) (net.Conn, error) {
		t.Error("a destination whose lookup failed or was refused must not be dialed")
		return nil, errors.New("not dialed")
	}
}

var oneAnswer = fakeResolver{addresses: []netip.Addr{netip.MustParseAddr("93.184.216.34")}}

// A page's lookups failed as "name lookup failed" while the same name resolved
// at once elsewhere on the machine: the line kept no kind, so nothing told a
// name server that failed from one that could not be asked, or from the
// proxy's own limit on addresses. Each line now keeps its kind, and still
// names neither the name nor the name server.
func TestEachLookupFailureIsLoggedAsItsOwnKind(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		result  fakeResolver
		reason  string
		lookups int32
	}{
		{"server failure", fakeResolver{err: dnsServerFailure}, "name lookup failed (server failure)", 2},
		{"server misbehaving", fakeResolver{err: dnsRefused}, "name lookup failed (server misbehaving)", 1},
		{"temporary failure", fakeResolver{err: dnsUnreachable}, "name lookup failed (temporary failure)", 2},
		{"timed out", fakeResolver{err: dnsTimeout}, "name lookup timed out", 2},
		{"not found", fakeResolver{err: dnsNotFound}, "name not found", 1},
		{"another kind", fakeResolver{err: dnsLameReferral}, "name lookup failed", 1},
		{"address count", fakeResolver{addresses: publicAddresses(17)}, "name lookup failed (more than 16 addresses)", 1},
	} {
		resolver := answering(tc.result)
		proxy, captured := proxyWithLog(resolver, neverDialed(t))
		if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusBadGateway {
			t.Errorf("%s: expected 502, got %d", tc.name, status)
		}
		lines := captured.all()
		if len(lines) != 1 || lines[0] != "browser egress tunnel failed (port 443): "+tc.reason {
			t.Errorf("%s: unexpected log %#v", tc.name, lines)
		}
		for _, line := range lines {
			if strings.Contains(line, "flaky") || strings.Contains(line, "192.0.2") || strings.Contains(line, "93.184") {
				t.Errorf("%s: the log must not name the destination, the name server or an address: %q", tc.name, line)
			}
		}
		if got := resolver.lookups.Load(); got != tc.lookups {
			t.Errorf("%s: expected %d lookups, got %d", tc.name, tc.lookups, got)
		}
	}
}

func TestALookupThatFailsForATemporaryReasonIsTriedOnceMore(t *testing.T) {
	t.Parallel()

	for _, first := range []*net.DNSError{dnsServerFailure, dnsUnreachable, dnsTimeout} {
		resolver := answering(fakeResolver{err: first}, oneAnswer)
		proxy, captured := proxyWithLog(resolver, opens)
		if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusOK {
			t.Errorf("%q, then an answer: expected the tunnel to open, got %d", first.Err, status)
		}
		if got := resolver.lookups.Load(); got != 2 {
			t.Errorf("%q, then an answer: expected 2 lookups, got %d", first.Err, got)
		}
		if lines := captured.all(); len(lines) != 0 {
			t.Errorf("%q, then an answer: a tunnel that opened is not a failed destination: %#v", first.Err, lines)
		}
	}

	// Once more, not again: the second failure fails the request, as its own kind.
	resolver := answering(fakeResolver{err: dnsUnreachable}, fakeResolver{err: dnsServerFailure}, oneAnswer)
	proxy, captured := proxyWithLog(resolver, neverDialed(t))
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusBadGateway {
		t.Errorf("two temporary failures: expected 502, got %d", status)
	}
	if got := resolver.lookups.Load(); got != 2 {
		t.Errorf("two temporary failures: expected 2 lookups, got %d", got)
	}
	if lines := captured.all(); len(lines) != 1 || lines[0] != "browser egress tunnel failed (port 443): name lookup failed (server failure)" {
		t.Errorf("two temporary failures: unexpected log %#v", lines)
	}
}

func TestALookupIsNotTriedAgainForANameThatDoesNotExistOrARequestThatIsGone(t *testing.T) {
	t.Parallel()

	// Each would answer the second time, so a lookup tried again would succeed.
	for _, first := range []*net.DNSError{dnsNotFound, dnsRefused, dnsLameReferral} {
		resolver := answering(fakeResolver{err: first}, oneAnswer)
		if _, err := testPolicy(resolver).resolve(context.Background(), "flaky.example", "443", 443); !errors.Is(err, first) {
			t.Errorf("%q: expected the first lookup's error, got %v", first.Err, err)
		}
		if got := resolver.lookups.Load(); got != 1 {
			t.Errorf("%q: expected 1 lookup, got %d", first.Err, got)
		}
	}

	// The browser gave up on the request while its lookup failed.
	gone, giveUp := context.WithCancel(context.Background())
	resolver := &countingResolver{lookup: func(context.Context, int32, string) ([]netip.Addr, error) {
		giveUp()
		return nil, dnsServerFailure
	}}
	if _, err := testPolicy(resolver).resolve(gone, "flaky.example", "443", 443); !errors.Is(err, dnsServerFailure) {
		t.Errorf("a request that is gone: expected the lookup's error, got %v", err)
	}
	if got := resolver.lookups.Load(); got != 1 {
		t.Errorf("a request that is gone: expected 1 lookup, got %d", got)
	}
}

// The limit on addresses is a refusal: it answers as before, is logged as
// itself, and is not looked up again.
func TestTooManyAddressesIsLoggedAsSuchAndNotTriedAgain(t *testing.T) {
	t.Parallel()

	resolver := answering(fakeResolver{addresses: publicAddresses(17)}, oneAnswer)
	proxy, captured := proxyWithLog(resolver, neverDialed(t))
	response := httptest.NewRecorder()
	proxy.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "http://flaky.example/", nil))
	if response.Code != http.StatusBadGateway || strings.TrimSpace(response.Body.String()) != "destination resolution failed" {
		t.Errorf("expected the unchanged 502 answer, got %d %q", response.Code, response.Body.String())
	}
	if lines := captured.all(); len(lines) != 1 || lines[0] != "browser egress request failed (port 80): name lookup failed (more than 16 addresses)" {
		t.Errorf("unexpected log %#v", lines)
	}
	if got := resolver.lookups.Load(); got != 1 {
		t.Errorf("expected 1 lookup, got %d", got)
	}

	// The limit itself is unchanged: 16 addresses open.
	proxy, _ = proxyWithLog(answering(fakeResolver{addresses: publicAddresses(16)}), opens)
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusOK {
		t.Errorf("16 addresses: expected the tunnel to open, got %d", status)
	}
}

func TestAPolicyRefusalIsNeverTriedAgain(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name      string
		result    fakeResolver
		authority string
		reason    string
		lookups   int32
	}{
		{"private answer", fakeResolver{addresses: []netip.Addr{netip.MustParseAddr("10.0.0.7")}}, "flaky.example:443",
			"destination denied (DNS returned prohibited IP)", 1},
		{"mixed answer", fakeResolver{addresses: []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("169.254.169.254")}},
			"flaky.example:443", "destination denied (DNS returned prohibited IP)", 1},
		{"local name", oneAnswer, "site.localhost:443", "destination denied (local or metadata hostname)", 0},
		{"port", oneAnswer, "flaky.example:8443", "destination denied (port is not allowed)", 0},
	} {
		resolver := answering(tc.result, oneAnswer)
		proxy, captured := proxyWithLog(resolver, neverDialed(t))
		if status := connectThrough(t, proxy, tc.authority); status != http.StatusForbidden {
			t.Errorf("%s: expected 403, got %d", tc.name, status)
		}
		if lines := captured.all(); len(lines) != 1 || !strings.HasSuffix(lines[0], "): "+tc.reason) {
			t.Errorf("%s: unexpected log %#v", tc.name, lines)
		}
		if got := resolver.lookups.Load(); got != tc.lookups {
			t.Errorf("%s: expected %d lookups, got %d", tc.name, tc.lookups, got)
		}
	}
}

// goResolverAsking is Go's own resolver asking a name server scripted here over
// an in-memory connection (net.Resolver's Dial), so a test sees the errors Go
// builds from a real answer; nothing leaves the process. rcode gives the
// answer's code for each query of lookup n; a success answers an A query
// with 93.184.216.34 and any other type with no address.
func goResolverAsking(rcode func(lookup int32) byte) *countingResolver {
	counted := &countingResolver{}
	goResolver := &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go answerOneQuery(server, rcode(counted.lookups.Load()))
		return client, nil
	}}
	counted.lookup = func(ctx context.Context, _ int32, host string) ([]netip.Addr, error) {
		return goResolver.LookupNetIP(ctx, "ip", host)
	}
	return counted
}

// answerOneQuery reads one query framed as over TCP (Go's resolver frames it so
// on a connection that is not a packet connection) and answers it.
func answerOneQuery(conn net.Conn, rcode byte) {
	defer conn.Close()
	var length [2]byte
	if _, err := io.ReadFull(conn, length[:]); err != nil {
		return
	}
	query := make([]byte, int(length[0])<<8|int(length[1]))
	if _, err := io.ReadFull(conn, query); err != nil || len(query) < 12 {
		return
	}
	end := 12
	for end < len(query) && query[end] != 0 {
		end += 1 + int(query[end])
	}
	end += 5 // the root label, the type and the class
	if end > len(query) {
		return
	}
	isA := query[end-4] == 0 && query[end-3] == 1
	// The query's id; a response with recursion desired and available; one question.
	response := append([]byte{query[0], query[1], 0x81, 0x80 | rcode, 0, 1, 0, 0, 0, 0, 0, 0}, query[12:end]...)
	if rcode == 0 && isA {
		response[7] = 1 // one answer: the question's name, A, IN, 60 s, 4 bytes
		response = append(response, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34)
	}
	_, _ = conn.Write(append([]byte{byte(len(response) >> 8), byte(len(response))}, response...))
}

func TestGoResolverAnswersKeepTheirKind(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		rcode   byte
		reason  string
		lookups int32
	}{
		{"SERVFAIL", 2, "name lookup failed (server failure)", 2},
		{"REFUSED", 5, "name lookup failed (server misbehaving)", 1},
		{"NXDOMAIN", 3, "name not found", 1},
	} {
		resolver := goResolverAsking(func(int32) byte { return tc.rcode })
		proxy, captured := proxyWithLog(resolver, neverDialed(t))
		if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusBadGateway {
			t.Errorf("%s: expected 502, got %d", tc.name, status)
		}
		if lines := captured.all(); len(lines) != 1 || lines[0] != "browser egress tunnel failed (port 443): "+tc.reason {
			t.Errorf("%s: unexpected log %#v", tc.name, lines)
		}
		if got := resolver.lookups.Load(); got != tc.lookups {
			t.Errorf("%s: expected %d lookups, got %d", tc.name, tc.lookups, got)
		}
	}

	// SERVFAIL, then an answer: the second lookup opens the tunnel.
	resolver := goResolverAsking(func(lookup int32) byte {
		if lookup == 1 {
			return 2
		}
		return 0
	})
	proxy, captured := proxyWithLog(resolver, opens)
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusOK {
		t.Errorf("SERVFAIL, then an answer: expected the tunnel to open, got %d", status)
	}
	if got := resolver.lookups.Load(); got != 2 {
		t.Errorf("SERVFAIL, then an answer: expected 2 lookups, got %d", got)
	}
	if lines := captured.all(); len(lines) != 0 {
		t.Errorf("SERVFAIL, then an answer: unexpected log %#v", lines)
	}
}
