package agent

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"

	"vista/internal/agentconfig"
	"vista/internal/provider"
)

// Admission limits, not targets or cancellation conditions. A saturated tree
// must always be able to finish its existing work and deliver reports.
const (
	maxActiveSubagents  = 12
	maxRunSubagents     = 32
	maxDelegationTokens = 2_000_000
)

type delegationAccess uint8

const (
	delegationOff delegationAccess = iota
	delegationByRequest
	delegationAllowed
)

func rootDelegation(enabled bool) delegationAccess {
	if enabled {
		return delegationAllowed
	}
	return delegationOff
}

func (s *runScope) access(taskID string, depth int) delegationAccess {
	if s == nil || s.delegationDisabled || depth >= agentconfig.MaxDelegationDepth {
		return delegationOff
	}
	if depth == 0 {
		return delegationAllowed
	}
	r := s.delegations
	if r != nil {
		r.mu.Lock()
		defer r.mu.Unlock()
		if t := r.tasks[taskID]; t != nil && t.runID == r.runID && t.completed == 0 {
			return t.access
		}
	}
	return delegationOff
}

type delegationPlan struct {
	access      delegationAccess
	fingerprint [sha256.Size]byte
}

func planDelegation(task, join string, grant *bool, depth int) delegationPlan {
	// Store only a digest, not an extra copy of each Session task's prompt.
	plan := delegationPlan{fingerprint: sha256.Sum256([]byte(strings.Join(strings.Fields(task), " ")))}
	if depth < agentconfig.MaxDelegationDepth {
		switch {
		case grant != nil && *grant:
			plan.access = delegationAllowed
		case grant == nil && join == "required":
			// Only a required task is guaranteed to have a live parent.
			plan.access = delegationByRequest
		}
	}
	return plan
}

func (r *delegationRegistry) capacityLocked() error {
	switch {
	case r.started >= maxRunSubagents || r.tokens >= maxDelegationTokens:
		return errors.New("delegation budget exhausted; finish the work directly, do not retry")
	case r.active >= maxActiveSubagents:
		return errors.New("subagent concurrency limit reached; continue directly, do not poll")
	}
	return nil
}

func (r *delegationRegistry) admitLocked(parentID string, plan delegationPlan) error {
	if err := r.capacityLocked(); err != nil {
		return err
	}
	if plan.fingerprint != [sha256.Size]byte{} {
		for ancestor := r.tasks[parentID]; ancestor != nil; ancestor = r.tasks[ancestor.parentID] {
			if ancestor.fingerprint == plan.fingerprint {
				return errors.New("cannot pass an ancestor's task down unchanged; solve it directly")
			}
		}
	}
	return nil
}

// Count completed model turns (including compaction) across the original run.
// Estimates are only used for admission, never for reported usage statistics.
func (s *runScope) accountTurn(ctx context.Context, turn provider.Turn, messages []provider.ChatMessage, schemas []map[string]any) {
	r := s.delegations
	if s.delegationDisabled || r == nil {
		return
	}
	var tokens int64
	if usage := turn.Usage; usage != nil && provider.ValidModelUsage(*usage) {
		tokens = usage.InputTokens + usage.OutputTokens
	}
	if tokens == 0 {
		tokens = provider.EstimateRequestTokens(ctx, messages, schemas) + turn.AssistantMessage(turn.Text).EstimateTokens()
	}
	r.mu.Lock()
	r.tokens = min(maxDelegationTokens, r.tokens+tokens)
	r.mu.Unlock()
}
