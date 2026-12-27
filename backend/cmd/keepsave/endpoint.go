package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

type operation int

const (
	opLogin operation = iota + 1
	opDoctor
	opProjects
	opRead
	opImport
	opExport
	opPromote
)

// Only a fixed operation can select a method and API path. No command or
// project name can replace the authority selected by the operator.
type endpoint struct {
	op                   operation
	project, environment string
}

var projectSegment = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func directBase(raw string) (*url.URL, error) {
	invalid := errors.New("use a direct HTTPS application URL or HTTP on loopback")
	base, err := url.Parse(raw)
	if err != nil || base.Hostname() == "" || base.User != nil || base.Opaque != "" || base.RawPath != "" ||
		strings.ContainsAny(raw, "?#\\") || strings.HasSuffix(base.Host, ":") || strings.Contains(base.Path, "//") {
		return nil, invalid
	}
	host := base.Hostname()
	ip, _ := netip.ParseAddr(host)
	local := strings.EqualFold(host, "localhost") || ip.IsLoopback()
	if base.Scheme != "https" && !(base.Scheme == "http" && local) {
		return nil, invalid
	}
	if port := base.Port(); port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil || number == 0 {
			return nil, invalid
		}
	}
	for _, segment := range strings.Split(base.Path, "/") {
		if segment == "." || segment == ".." {
			return nil, invalid
		}
	}
	return base, nil
}

func (e endpoint) resolve(address string) (string, string, error) {
	base, err := directBase(address)
	if err != nil {
		return "", "", err
	}
	base.Path = strings.TrimSuffix(base.Path, "/") + "/api/v1"
	method := http.MethodGet
	switch e.op {
	case opLogin:
		method = http.MethodPost
		base.Path += "/auth/login"
	case opDoctor:
		base.Path += "/operator/readiness"
	case opProjects:
		base.Path += "/projects"
	case opRead, opExport, opImport, opPromote:
		if !projectSegment.MatchString(e.project) {
			return "", "", errors.New("invalid project ID")
		}
		base.Path += "/projects/" + e.project
		switch e.op {
		case opRead, opExport:
			switch e.environment {
			case "alpha", "uat", "prod":
				base.RawQuery = url.Values{"environment": {e.environment}}.Encode()
			default:
				return "", "", errors.New("environment must be alpha, uat or prod")
			}
			if e.op == opRead {
				base.Path += "/secrets"
			} else {
				base.Path += "/env-export"
			}
		case opImport:
			method = http.MethodPost
			base.Path += "/env-import"
		case opPromote:
			method = http.MethodPost
			base.Path += "/promote"
		}
	default:
		return "", "", errors.New("invalid API operation")
	}
	return method, base.String(), nil
}

// Resolve the destination before attaching any credentials. Never replay
// an import or forward credentials to a redirect destination.
func (c *CLI) sendDirect(ctx context.Context, target endpoint, body io.Reader) (*http.Response, error) {
	method, address, err := target.resolve(c.apiURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, address, body)
	if err != nil {
		return nil, errors.New("invalid API request")
	}
	req.Header.Set("Content-Type", "application/json")
	// Match the API middleware once. Never retry a denied scoped request
	// with the caller's potentially more powerful human session.
	switch {
	case target.op == opLogin:
		// Password exchange carries no previous authority.
	case target.op == opRead && c.apiKey != "":
		req.Header.Set("X-API-Key", c.apiKey)
	case c.token != "":
		req.Header.Set("Authorization", "Bearer "+c.token)
	case target.op == opRead:
		return nil, errors.New("secret read requires a workload key or sign-in token")
	default:
		return nil, errors.New("this operation requires a human sign-in token")
	}
	client := *c.client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("could not reach the configured API directly")
	}
	return resp, nil
}
