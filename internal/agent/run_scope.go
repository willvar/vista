package agent

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"

	"vista/internal/agentconfig"
	"vista/internal/appdirs"
	"vista/internal/mcphost"
)

type runScope struct {
	mediaMu    sync.Mutex
	mediaStops map[string]context.CancelFunc
	events     *runtimeMailbox
	mcp        *mcphost.Execution
	modelTurns atomic.Int32
	// Read once at the root run's start and shared unchanged by all descendants.
	delegationDepth int
	htmlReplies     bool
	// A separate flag preserves the difference between an explicit zero and an
	// uninitialized runScope used by tests or internal callers.
	delegationDepthSet bool
	delegations        *delegationRegistry
}

func (s *runScope) delegationLimit() int {
	if s == nil || !s.delegationDepthSet {
		return agentconfig.DefaultDelegationDepth
	}
	return s.delegationDepth
}

func newRunScope(ctx context.Context, delegations *delegationRegistry) (*runScope, error) {
	configDir, err := appdirs.ConfigFor(ctx)
	if err != nil {
		return nil, err
	}
	settings, err := agentconfig.ReadSettings(configDir)
	if err != nil {
		return nil, fmt.Errorf("read agent settings: %w", err)
	}
	if delegations == nil {
		delegations = newDelegationRegistry()
	}
	return &runScope{events: newRuntimeMailbox(), delegationDepth: settings.DelegationDepth, delegationDepthSet: true, htmlReplies: settings.HTMLReplies, delegations: delegations}, nil
}
