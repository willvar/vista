package agent

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"vista/internal/workerproto"
)

var errSessionReadRef = errors.New("invalid ref: copy a session ID, readRef, or nextRef unchanged")

// A read reference is an address, not authorization. Resolve it through the
// caller's workspace and the same visible history as a fresh read.
type sessionReadRef struct {
	sessionID string
	kind      string
	sequence  int64
	runID     string
	turn      int32
	offset    int64
}

func (r sessionReadRef) String() string {
	switch r.kind {
	case "before":
		return fmt.Sprintf("%s/before/%d", r.sessionID, r.sequence)
	case "message":
		return fmt.Sprintf("%s/message/%d/%d", r.sessionID, r.sequence, r.offset)
	case "output":
		return fmt.Sprintf("%s/output/%s/%d/%d", r.sessionID, url.PathEscape(r.runID), r.turn, r.offset)
	default:
		return r.sessionID
	}
}

func (r sessionReadRef) nextRef(next, end int64) string {
	if next >= end {
		return ""
	}
	r.offset = next
	return r.String()
}

func messageReadRef(sessionID string, sequence int64) string {
	return (sessionReadRef{sessionID: sessionID, kind: "message", sequence: sequence}).String()
}

func reportReadRef(sessionID string, output *workerproto.OutputRef) string {
	if sessionID == "" || output == nil || output.ArtifactID != "" || output.RunID == "" || output.Turn <= 0 {
		return ""
	}
	return (sessionReadRef{sessionID: sessionID, kind: "output", runID: output.RunID, turn: output.Turn}).String()
}

func parseSessionReadRef(raw, current string) (sessionReadRef, error) {
	if len(raw) > 320 { // Allows a UUID, a path-escaped 64-byte run ID and all numeric coordinates.
		return sessionReadRef{}, errSessionReadRef
	}
	parts := strings.Split(raw, "/")
	ref := sessionReadRef{sessionID: parts[0]}
	if raw == "" {
		ref.sessionID = current
	}
	if len(parts) == 3 && parts[0] == "output" {
		// Old retained reports only have run and turn coordinates.
		ref.sessionID, parts = current, []string{current, "output", parts[1], parts[2], "0"}
	}
	if ref.sessionID == "" || ref.sessionID != current && !canonicalSessionID(ref.sessionID) {
		return sessionReadRef{}, errSessionReadRef
	}
	var err error
	switch {
	case len(parts) == 1:
	case len(parts) == 3 && parts[1] == "before", len(parts) == 4 && parts[1] == "message":
		ref.kind = parts[1]
		ref.sequence, err = strconv.ParseInt(parts[2], 10, 64)
		if err != nil || ref.sequence < 1 {
			return sessionReadRef{}, errSessionReadRef
		}
		if ref.kind == "message" {
			ref.offset, err = strconv.ParseInt(parts[3], 10, 64)
		}
	case len(parts) == 5 && parts[1] == "output":
		ref.kind = "output"
		ref.runID, err = url.PathUnescape(parts[2])
		if err != nil || ref.runID == "" || len(ref.runID) > 64 {
			return sessionReadRef{}, errSessionReadRef
		}
		turn, turnErr := strconv.ParseInt(parts[3], 10, 32)
		if turnErr != nil || turn <= 0 {
			return sessionReadRef{}, errSessionReadRef
		}
		ref.turn = int32(turn)
		ref.offset, err = strconv.ParseInt(parts[4], 10, 64)
	default:
		return sessionReadRef{}, errSessionReadRef
	}
	if err != nil || ref.offset < 0 {
		return sessionReadRef{}, errSessionReadRef
	}
	return ref, nil
}

func canonicalSessionID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed.String() == id
}
