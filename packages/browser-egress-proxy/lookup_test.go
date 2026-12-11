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
	"time"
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
	// Answers that cannot be used, not temporary: no answer from a name server
	// that does not look names up, an answer that cannot be read, and one that
	// does not match the question.
	dnsLameReferral = &net.DNSError{Err: "lame referral", Name: "flaky.example", Server: "192.0.2.53:53"}
	dnsUnreadable   = &net.DNSError{Err: "cannot unmarshal DNS message", Name: "flaky.example", Server: "192.0.2.53:53"}
	dnsMismatched   = &net.DNSError{Err: "invalid DNS response", Name: "flaky.example", Server: "192.0.2.53:53"}
	// Any other text, such as a TCP name server that closed the connection.
	dnsOther = &net.DNSError{Err: "EOF", Name: "flaky.example", Server: "192.0.2.53:53"}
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
		{"lame referral", fakeResolver{err: dnsLameReferral}, "name lookup failed (lame referral)", 1},
		{"unreadable answer", fakeResolver{err: dnsUnreadable}, "name lookup failed (unreadable answer)", 1},
		{"mismatched answer", fakeResolver{err: dnsMismatched}, "name lookup failed (unreadable answer)", 1},
		{"another kind", fakeResolver{err: dnsOther}, "name lookup failed", 1},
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

// nameServerAnswer is how the name server scripted in these tests answers one
// query for the looked-up name: with rcode, which when 0 answers an IPv4 query
// with 93.184.216.34 and an IPv6 query with no address, or in one of the ways
// below.
type nameServerAnswer struct {
	rcode byte
	// after waits this long before answering.
	after time.Duration
	// lost reads the query and never answers it.
	lost bool
	// lame answers with no answer and no recursion: Go's "lame referral".
	lame bool
	// otherID answers another query's id: Go's "invalid DNS response".
	otherID bool
	// garbled answers with a message too short to read: Go's "cannot
	// unmarshal DNS message".
	garbled bool
}

// goResolverAnswering is Go's own resolver asking a name server scripted here
// over an in-memory connection (net.Resolver's Dial), so a test sees the
// errors Go builds from real answers; nothing leaves the process. answer gives
// the answer to each query of lookup n (from 1), by whether it asks for IPv4
// addresses.
func goResolverAnswering(answer func(lookup int32, ipv4 bool) nameServerAnswer) *countingResolver {
	counted := &countingResolver{}
	goResolver := &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		lookup := counted.lookups.Load()
		go answerOneQuery(server, func(ipv4 bool) nameServerAnswer { return answer(lookup, ipv4) })
		return client, nil
	}}
	counted.lookup = func(ctx context.Context, _ int32, host string) ([]netip.Addr, error) {
		return goResolver.LookupNetIP(ctx, "ip", host)
	}
	return counted
}

// goResolverAsking answers every query of lookup n with the code rcode(n).
func goResolverAsking(rcode func(lookup int32) byte) *countingResolver {
	return goResolverAnswering(func(lookup int32, _ bool) nameServerAnswer {
		return nameServerAnswer{rcode: rcode(lookup)}
	})
}

// lookedUpName is "flaky.example" as a query carries it. Any other name is one
// the resolver's search list made, answered "no such name" at once, so a test
// does not depend on the machine's resolver configuration.
var lookedUpName = []byte("\x05flaky\x07example\x00")

// answerOneQuery reads one query framed as over TCP (Go's resolver frames it so
// on a connection that is not a packet connection) and answers it.
func answerOneQuery(conn net.Conn, answer func(ipv4 bool) nameServerAnswer) {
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
	ipv4 := query[end-4] == 0 && query[end-3] == 1
	script := nameServerAnswer{rcode: 3}
	if string(query[12:end-4]) == string(lookedUpName) {
		script = answer(ipv4)
	}
	if script.lost {
		_, _ = io.Copy(io.Discard, conn) // until the resolver gives up on it
		return
	}
	time.Sleep(script.after)
	// The query's id; a response with recursion desired and, unless lame,
	// available; one question.
	flags := 0x80 | script.rcode
	if script.lame {
		flags = script.rcode
	}
	response := append([]byte{query[0], query[1], 0x81, flags, 0, 1, 0, 0, 0, 0, 0, 0}, query[12:end]...)
	if script.rcode == 0 && ipv4 && !script.lame {
		response[7] = 1 // one answer: the question's name, A, IN, 60 s, 4 bytes
		response = append(response, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34)
	}
	if script.otherID {
		response[1]++
	}
	if script.garbled {
		response = response[:3]
	}
	_, _ = conn.Write(append([]byte{byte(len(response) >> 8), byte(len(response))}, response...))
}

func TestGoResolverAnswersKeepTheirKind(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		answer  nameServerAnswer
		reason  string
		lookups int32
	}{
		{"SERVFAIL", nameServerAnswer{rcode: 2}, "name lookup failed (server failure)", 2},
		{"REFUSED", nameServerAnswer{rcode: 5}, "name lookup failed (server misbehaving)", 1},
		{"NXDOMAIN", nameServerAnswer{rcode: 3}, "name not found", 1},
		{"lame referral", nameServerAnswer{lame: true}, "name lookup failed (lame referral)", 1},
		{"another query's id", nameServerAnswer{otherID: true}, "name lookup failed (unreadable answer)", 1},
		{"garbled", nameServerAnswer{garbled: true}, "name lookup failed (unreadable answer)", 1},
	} {
		resolver := goResolverAnswering(func(int32, bool) nameServerAnswer { return tc.answer })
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

// A query that is lost ends its lookup when the lookup's time runs out. The
// second lookup gets time of its own: had it shared the first one's, it
// would end at once, and the timeout would never be tried again.
func TestALookupThatRanOutOfTimeIsTriedOnceMoreWithItsOwnTime(t *testing.T) {
	t.Parallel()
	const tryTime = 200 * time.Millisecond

	resolver := goResolverAnswering(func(lookup int32, _ bool) nameServerAnswer {
		return nameServerAnswer{lost: lookup == 1}
	})
	proxy, captured := proxyWithLog(resolver, opens)
	proxy.policy.timeout = tryTime
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusOK {
		t.Errorf("a lost query, then an answer: expected the tunnel to open, got %d", status)
	}
	if got := resolver.lookups.Load(); got != 2 {
		t.Errorf("a lost query, then an answer: expected 2 lookups, got %d", got)
	}
	if lines := captured.all(); len(lines) != 0 {
		t.Errorf("a lost query, then an answer: unexpected log %#v", lines)
	}

	// Lost twice: the request fails as a timeout after two tries of their own
	// length, and not a third.
	resolver = goResolverAnswering(func(int32, bool) nameServerAnswer { return nameServerAnswer{lost: true} })
	proxy, captured = proxyWithLog(resolver, neverDialed(t))
	proxy.policy.timeout = tryTime
	started := time.Now()
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusBadGateway {
		t.Errorf("lost twice: expected 502, got %d", status)
	}
	if elapsed := time.Since(started); elapsed < 2*tryTime || elapsed > 2*tryTime+3*time.Second {
		t.Errorf("lost twice: expected two tries of %v each, took %v", tryTime, elapsed)
	}
	if got := resolver.lookups.Load(); got != 2 {
		t.Errorf("lost twice: expected 2 lookups, got %d", got)
	}
	if lines := captured.all(); len(lines) != 1 || lines[0] != "browser egress tunnel failed (port 443): name lookup timed out" {
		t.Errorf("lost twice: unexpected log %#v", lines)
	}
}

// Go asks for a name's IPv4 and IPv6 addresses at once and, when neither has
// one, reports the error of the query that answered last. A failed IPv4 query
// that answers after the name's empty IPv6 answer is a server failure and is
// tried again; one that answers before it reads "name not found" and is not.
// Asking for each family on its own would see it, but Go's IPv6 lookup leaves
// out IPv4-mapped answers, which the refusal of mixed answers must see.
func TestGoReportsTheErrorOfTheQueryThatAnsweredLast(t *testing.T) {
	t.Parallel()
	const later = 100 * time.Millisecond

	resolver := goResolverAnswering(func(lookup int32, ipv4 bool) nameServerAnswer {
		if lookup == 1 && ipv4 {
			return nameServerAnswer{rcode: 2, after: later}
		}
		return nameServerAnswer{}
	})
	proxy, captured := proxyWithLog(resolver, opens)
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusOK {
		t.Errorf("IPv4 fails last: expected the tunnel to open, got %d", status)
	}
	if got := resolver.lookups.Load(); got != 2 {
		t.Errorf("IPv4 fails last: expected 2 lookups, got %d", got)
	}
	if lines := captured.all(); len(lines) != 0 {
		t.Errorf("IPv4 fails last: unexpected log %#v", lines)
	}

	resolver = goResolverAnswering(func(lookup int32, ipv4 bool) nameServerAnswer {
		switch {
		case lookup == 1 && ipv4:
			return nameServerAnswer{rcode: 2}
		case lookup == 1:
			return nameServerAnswer{after: later}
		default:
			return nameServerAnswer{}
		}
	})
	proxy, captured = proxyWithLog(resolver, neverDialed(t))
	if status := connectThrough(t, proxy, "flaky.example:443"); status != http.StatusBadGateway {
		t.Errorf("IPv4 fails first: expected 502, got %d", status)
	}
	if got := resolver.lookups.Load(); got != 1 {
		t.Errorf("IPv4 fails first: expected 1 lookup, got %d", got)
	}
	if lines := captured.all(); len(lines) != 1 || lines[0] != "browser egress tunnel failed (port 443): name not found" {
		t.Errorf("IPv4 fails first: unexpected log %#v", lines)
	}
}
