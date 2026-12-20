package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"vista/internal/instance"
	"vista/internal/mcphost"
	"vista/internal/modeltrace"
	"vista/internal/network"
	"vista/internal/platform"
	"vista/internal/provider"
	"vista/internal/replylanguage"
	"vista/internal/tools"
	"vista/internal/workerproto"
)

const maxToolResult = tools.MaxToolResultBytes
const maxToolResultLines = tools.MaxToolResultLines
const maxStreamContinuations = 3

func Run(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error) (string, error) {
	return RunWithInputs(ctx, command, emit, nil)
}

func RunWithInputs(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error, inputs <-chan workerproto.Command) (string, error) {
	return RunWithJobs(ctx, command, emit, inputs, nil)
}

func RunWithJobs(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error, inputs <-chan workerproto.Command, jobs *tools.BackgroundManager) (string, error) {
	return runWithInputSource(ctx, command, emit, inputs, nil, jobs)
}

// The Server supplies an already committed input at each decision boundary.
// No copied Worker queue can become stale after an acknowledged edit/withdrawal.
func RunWithInputSource(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error, nextInput func(*workerproto.CompletedReply) (*workerproto.Command, error), jobs *tools.BackgroundManager) (string, error) {
	return runWithInputSource(ctx, command, emit, nil, nextInput, jobs)
}

func runWithInputSource(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error, inputs <-chan workerproto.Command, nextInput func(*workerproto.CompletedReply) (*workerproto.Command, error), jobs *tools.BackgroundManager) (string, error) {
	scope, err := newRunScope(ctx, nil)
	if err != nil {
		return "", err
	}
	// Standalone callers have no session lifetime beyond this call.
	scope.delegations.sessionCtx = ctx
	if command.MCPHost.Managed || command.MCPHost.Endpoint != "" {
		stateDir, err := instance.DirFor(ctx)
		if err != nil {
			return "", err
		}
		scope.mcp = mcphost.NewExecution(ctx, command.MCPHost, stateDir, mcphost.Definitions(command.MCPServers, command.SearchProviders))
		defer scope.mcp.Close()
	}
	defer scope.delegations.close()
	return runWithScope(ctx, command, emit, inputs, nextInput, jobs, scope)
}

func runWithScope(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error, inputs <-chan workerproto.Command, nextInput func(*workerproto.CompletedReply) (*workerproto.Command, error), jobs *tools.BackgroundManager, scope *runScope) (string, error) {
	return run(ctx, command, emit, scope, 0, inputs, nextInput, jobs, false)
}

func run(ctx context.Context, command workerproto.Command, emit func(workerproto.Result) error, scope *runScope, depth int, inputs <-chan workerproto.Command, nextInput func(*workerproto.CompletedReply) (*workerproto.Command, error), jobs *tools.BackgroundManager, taskStarted bool) (answer string, runErr error) {
	ctx = network.WithPolicy(ctx, command.Network)
	if scope.mcp != nil {
		ctx = scope.mcp.Context(ctx)
	}
	ctx = replylanguage.WithDefault(ctx, command.ReplyLanguage)
	if command.TaskID == "" {
		command.TaskID = "main"
	}
	if depth > 0 || provider.RequestStateFromContext(ctx) == nil {
		ctx = provider.WithRequestState(ctx, new(provider.RequestState))
	}
	if depth > 0 && command.Model.SessionID != "" {
		command.Model.SessionID += "/task/" + command.TaskID
	}
	if scope.events == nil {
		scope.events = newRuntimeMailbox()
	}
	var completion checklistCompletion
	var emitMu sync.Mutex
	parentEmit := emit
	emit = func(result workerproto.Result) error {
		// Keep snapshot replacement in the same order as persistence ACKs.
		emitMu.Lock()
		defer emitMu.Unlock()
		if result.TaskID == "" {
			result.TaskID, result.ParentTaskID, result.Depth = command.TaskID, command.ParentTaskID, depth
			prefix := ""
			if depth > 0 {
				prefix = command.TaskID + "/"
			}
			if result.Tool != nil {
				copy := *result.Tool
				copy.CallID = prefix + copy.CallID
				if depth > 0 {
					copy.Name = "subagent/" + copy.Name
				}
				result.Tool = &copy
			}
			if result.Artifact != nil {
				copy := *result.Artifact
				copy.CallID = prefix + copy.CallID
				copy.TaskID, copy.ParentTaskID = command.TaskID, command.ParentTaskID
				result.Artifact = &copy
			}
		}
		if err := parentEmit(result); err != nil {
			return err
		}
		completion.observe(result)
		return nil
	}
	task := workerproto.AgentTask{ID: command.TaskID, ParentID: command.ParentTaskID, Join: command.Join, Title: textPrefix(command.Prompt, 300), Status: "started"}
	if depth > 0 {
		task.Title = command.Prompt
	}
	startedTask := task
	var report *workerproto.OutputRef
	defer func() {
		task.Status, task.Report = "succeeded", report
		if runErr != nil {
			task.Status = "failed"
			if ctx.Err() != nil {
				task.Status = "canceled"
			}
		}
		if err := emit(workerproto.Result{RunID: command.RunID, Kind: "agent_task", Task: &task}); err != nil {
			runErr = errors.Join(runErr, err)
		}
	}()
	// Required/best-effort descendants finish with their parent; detached tasks
	// remain owned by the Session and keep their original trace identity.
	defer scope.delegations.closeChildren(command.TaskID)
	if !taskStarted {
		if err := emit(workerproto.Result{RunID: command.RunID, Kind: "agent_task", Task: &startedTask}); err != nil {
			return "", err
		}
	}
	purpose := provider.PurposeConversation
	if depth > 0 {
		purpose = provider.PurposeSubagent
	}
	command.Model = provider.ForPurpose(command.Model, purpose)
	mcp := newMCPManager(command.MCPServers)
	defer mcp.close()
	toolCtx, cancelTools := context.WithCancel(ctx)
	var toolWork sync.WaitGroup
	defer func() { cancelTools(); toolWork.Wait() }()
	access := scope.access(command.TaskID, depth)
	prepared, err := prepareContext(ctx, command, emit, depth, access, scope.htmlReplies)
	if err != nil {
		return "", err
	}
	messages := prepared.messages
	if depth == 0 {
		completion.replace(prepared.checklist)
		if err := retainPromptPrefix(ctx, command, scope.modelTurns.Load()+1, prepared.prefix, emit); err != nil {
			return "", err
		}
	}
	// Keep the display aligned with the retained context at decision boundaries,
	// including the final answer and cancellation after completed tools.
	defer func() {
		runErr = errors.Join(runErr, emitContextUsage(ctx, command, messages, prepared.applyModel(messages, command.Model), depth, emit))
	}()
	runChild := func(ctx context.Context, child workerproto.Command, childEmit func(workerproto.Result) error) (string, error) {
		return run(ctx, child, childEmit, scope, depth+1, nil, nil, jobs, true)
	}
	compactor := newExecutionCompactor(messages)
	overflowRecoveries := 0
	streamContinuations := 0
	resumeStream := false
	var wokenInput *workerproto.Command
	consumeInputs := func(reply *workerproto.CompletedReply) (int, error) {
		count := 0
		for {
			var input workerproto.Command
			if wokenInput != nil {
				input, wokenInput = *wokenInput, nil
			} else if nextInput != nil {
				pending, err := nextInput(reply)
				if err != nil {
					return count, err
				}
				if pending == nil {
					return count, nil
				}
				input = *pending
			} else {
				select {
				case pending, ok := <-inputs:
					if !ok {
						return count, nil
					}
					input = pending
				default:
					return count, nil
				}
			}
			if input.InputID == "" || input.RunID != command.RunID || input.Prompt == "" && len(input.Images) == 0 {
				continue
			}
			if nextInput == nil {
				if err := emit(workerproto.Result{RunID: command.RunID, Kind: "input_delivered", InputID: input.InputID, Reply: reply}); err != nil {
					return count, err
				}
			}
			reply = nil
			command.MessageSequence = max(command.MessageSequence, input.MessageSequence)
			command.Debug = input.Debug
			provider.RequestStateFromContext(ctx).Reset()
			if input.ReplyLanguage != "" {
				command.ReplyLanguage = input.ReplyLanguage
				ctx = replylanguage.WithDefault(ctx, input.ReplyLanguage)
			}
			messages = append(messages, (provider.ChatMessage{Role: "user", Content: input.Prompt, Resources: input.Images}).WithVisualInput(true))
			if nextInput == nil && input.Model.Provider != "" {
				command.Model = provider.ForPurpose(input.Model, purpose)
			}
			if command.SessionID != "" && depth == 0 {
				command.Model.SessionID = command.SessionID
			}
			var prefixErr error
			messages, prefixErr = prepared.updateLanguage(ctx, command, messages, scope.modelTurns.Load()+1, emit)
			if prefixErr != nil {
				return count, prefixErr
			}
			count++
		}
	}
	source, durableEvents := ctx.Value(runtimeSourceKey{}).(RuntimeSource)
	consumeEvents := func(reply *workerproto.CompletedReply) (int, error) {
		if err := scope.events.err(command.RunID); err != nil {
			return 0, err
		}
		var events []workerproto.RuntimeEvent
		var err error
		if durableEvents {
			events, err = source.Poll(ctx, command.RunID, command.TaskID)
		} else {
			events = scope.events.local(command.TaskID)
		}
		if err != nil {
			return 0, err
		}
		if len(events) > 0 && reply != nil && depth == 0 {
			if err := emit(workerproto.Result{RunID: command.RunID, Kind: "reply_checkpoint", Reply: reply}); err != nil {
				return 0, err
			}
		}
		for _, event := range events {
			notice, err := runtimeMessage(ctx, command.SessionID, event)
			if err != nil {
				return 0, err
			}
			if err := retainRuntimeEvent(ctx, command, event, scope.modelTurns.Load(), notice, depth, emit); err != nil {
				return 0, err
			}
			messages = append(messages, notice)
			scope.events.acknowledge(command.RunID, event)
			scope.delegations.collectedEvent(event)
		}
		return len(events), nil
	}
	waitForResults := func(reply *workerproto.CompletedReply, pending func() (hasPending, onlyBackground bool)) (bool, error) {
		waitingForBackground := false
		setWaiting := func(waiting bool) error {
			if depth != 0 || waiting == waitingForBackground {
				return nil
			}
			waitingForBackground = waiting
			status := "resumed"
			if waiting {
				status = "waiting"
			}
			return emit(workerproto.Result{RunID: command.RunID, Kind: "run_background_wait", Status: status})
		}
		for {
			// Capture wake generations before inspecting current state. A result
			// or input arriving during either read closes one of these channels.
			changed := scope.events.wake()
			scope.delegations.mu.Lock()
			childrenChanged := scope.delegations.changed
			scope.delegations.mu.Unlock()
			var inputChanged <-chan struct{}
			if durableEvents {
				inputChanged = source.Changed()
			}
			if count, err := consumeInputs(reply); err != nil {
				return false, err
			} else if count > 0 {
				return true, setWaiting(false)
			}
			if count, err := consumeEvents(reply); err != nil {
				return false, err
			} else if count > 0 {
				return true, setWaiting(false)
			}
			hasPending, onlyBackground := pending()
			if !hasPending {
				return false, setWaiting(false)
			}
			if reply != nil && depth == 0 {
				if err := emit(workerproto.Result{RunID: command.RunID, Kind: "reply_checkpoint", Reply: reply}); err != nil {
					return false, err
				}
				reply = nil
			}
			if len(scope.delegations.pendingReviews(command.TaskID)) != 0 {
				return true, setWaiting(false)
			}
			if err := setWaiting(onlyBackground); err != nil {
				return false, err
			}
			select {
			case <-ctx.Done():
				return false, ctx.Err()
			case <-changed:
			case <-childrenChanged:
			case <-inputChanged:
			case input, ok := <-inputs:
				if ok {
					wokenInput = &input
				} else {
					inputs = nil
				}
			}
		}
	}
	var lastJobRead runningJobRead
turnLoop:
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if count, err := consumeInputs(nil); err != nil {
			return "", err
		} else if count > 0 {
			lastJobRead = runningJobRead{}
			resumeStream = false // New user input takes priority over recovery.
		}
		if count, err := consumeEvents(nil); err != nil {
			return "", err
		} else if count > 0 {
			lastJobRead = runningJobRead{}
		}
		if access == delegationByRequest {
			// Only the requesting child changes tool access, never its siblings.
			if next := scope.access(command.TaskID, depth); next != access {
				access = next
				prepared.schemas = prepared.tools.schemas(depth, access, len(command.MCPServers) > 0)
				if access == delegationAllowed {
					prepared.systemBase += delegationPrompt
				}
			}
		}
		offeredTools := prepared.applyModel(messages, command.Model)
		prepared.reviews = scope.delegations.pendingReviews(command.TaskID)
		if len(prepared.reviews) != 0 && len(offeredTools) != 0 {
			offeredTools = append(offeredTools[:len(offeredTools):len(offeredTools)], resolveDelegationSchema)
		}
		if err := emitContextUsage(ctx, command, messages, offeredTools, depth, emit); err != nil {
			return "", err
		}
		providerID := command.Model.ProviderID
		if providerID == "" {
			providerID = command.Model.Provider
		}
		turnID := scope.modelTurns.Add(1)
		if err := emit(workerproto.Result{RunID: command.RunID, Kind: "model_request", Turn: turnID, Depth: depth, ModelUse: &workerproto.ModelUse{Provider: providerID, ID: command.Model.ID, Key: command.Model.Key, ReasoningEffort: provider.ModelReasoningEffort(command.Model)}}); err != nil {
			return "", err
		}
		var pendingStream strings.Builder
		pendingKind := ""
		var lastFlush time.Time
		flushStream := func() error {
			if pendingStream.Len() == 0 {
				return nil
			}
			fragment := pendingStream.String()
			pendingStream.Reset()
			lastFlush = time.Now()
			return emit(workerproto.Result{RunID: command.RunID, Kind: pendingKind, Turn: turnID, Depth: depth, Content: fragment})
		}
		appendStream := func(kind, fragment string) error {
			if pendingKind != kind {
				if err := flushStream(); err != nil {
					return err
				}
				pendingKind = kind
			}
			for fragment != "" {
				n := min(len(fragment), 2048)
				for n > 0 && !utf8.ValidString(fragment[:n]) {
					n--
				}
				if n == 0 {
					return errors.New("model stream has an invalid UTF-8 boundary")
				}
				if pendingStream.Len()+n > 2048 {
					if err := flushStream(); err != nil {
						return err
					}
				}
				pendingStream.WriteString(fragment[:n])
				fragment = fragment[n:]
				if pendingStream.Len() >= 1024 || time.Since(lastFlush) >= 250*time.Millisecond {
					if err := flushStream(); err != nil {
						return err
					}
				}
			}
			return nil
		}
		hasVisual := false
		for _, message := range messages {
			if message.VisualInput() || len(message.Images)+len(message.InlineMedia) > 0 {
				hasVisual = true
				break
			}
		}
		if hasVisual {
			if err := emit(workerproto.Result{RunID: command.RunID, Kind: "media_admission", Metrics: &workerproto.Metrics{RSSBytes: platform.RSS()}}); err != nil {
				return "", err
			}
		}
		requestMessages, requestErr := materializeResources(ctx, command, messages)
		if requestErr != nil {
			return "", requestErr
		}
		if len(prepared.reviews) != 0 {
			// Live coordination only: a restored or compacted turn cannot decide
			// a previous child's request. Tool calls and outcomes are still traced.
			requestMessages = append(requestMessages, prepared.reviews.notice())
		}
		if resumeStream {
			// This is a new model turn, not a replay of the truncated response.
			requestMessages = append(requestMessages, provider.ChatMessage{Role: "system", Content: "The previous model response was interrupted. Continue the user's current task from the completed history. Do not repeat tools with recorded results or assume the interrupted response completed."})
			resumeStream = false
		}
		requestCtx := withModelDiagnostics(ctx, modeltrace.Scope{Enabled: command.Debug, SessionID: command.SessionID, RunID: command.RunID, TaskID: command.TaskID, Turn: turnID, Purpose: "conversation"}, emit)
		requestCtx = provider.WithModelRetryObserver(requestCtx, func(retry provider.ModelRetry) error {
			if retry.Status == "requesting" {
				return emit(workerproto.Result{RunID: command.RunID, Kind: "model_request", Turn: turnID, Depth: depth, ModelUse: &workerproto.ModelUse{Provider: providerID, ID: command.Model.ID, Key: command.Model.Key, ReasoningEffort: provider.ModelReasoningEffort(command.Model)}})
			}
			state := &workerproto.ModelRetry{Attempt: retry.Attempt, MaxRetries: retry.MaxRetries, Error: workerproto.TextPreview(retry.Error, workerproto.MaxErrorBytes)}
			if !retry.RetryAt.IsZero() {
				state.RetryAt = retry.RetryAt.Format(time.RFC3339Nano)
			}
			return emit(workerproto.Result{RunID: command.RunID, Kind: "model_retry", Turn: turnID, Depth: depth, Status: retry.Status, ModelRetry: state})
		})
		turn, err := provider.ModelTurnStreamWithReasoning(requestCtx, command.Model, requestMessages, offeredTools,
			func(fragment string) error { return appendStream("model_delta", fragment) },
			func(fragment string) error { return appendStream("model_reasoning_delta", fragment) })
		if err == nil || turn.Usage != nil {
			scope.accountTurn(requestCtx, turn, requestMessages, offeredTools)
		}
		if flushErr := flushStream(); flushErr != nil {
			return "", flushErr
		}
		if err != nil {
			if depth == 0 && ctx.Err() == nil && provider.IsModelStreamDisconnect(err) && streamContinuations < maxStreamContinuations {
				pendingTools, pendingJobs := scope.events.pendingKinds(command.RunID, command.TaskID)
				unknown := pendingTools || pendingJobs || scope.delegations.hasUncollectedRequired(command.TaskID)
				for _, message := range messages {
					unknown = unknown || (message.Role == "tool" && message.Content == unknownToolOutcome)
				}
				if !unknown {
					streamContinuations++
					resumeStream = true
					continue turnLoop
				}
			}
			if provider.IsContextOverflow(err) {
				if overflowRecoveries >= 2 {
					return "", fmt.Errorf("context overflow persisted after two compaction attempts: %w", err)
				}
				overflowRecoveries++
				next, compacted, compactErr := compactor.compact(ctx, command, messages, offeredTools, emit, scope, depth)
				if compactErr != nil {
					return "", fmt.Errorf("could not recover context overflow: %w", errors.Join(err, compactErr))
				}
				if compacted {
					messages = next
					continue turnLoop
				}
			}
			return "", err
		}
		overflowRecoveries = 0
		prepared.instructions.acknowledge(messages)
		// A successful request has seen its selected images. Keep only references
		// for later turns; failed requests retain activation for overflow retry.
		for i := range messages {
			messages[i] = messages[i].WithVisualInput(false)
		}
		if turn.FinishReason != "" || turn.Usage != nil {
			result := &workerproto.ModelResult{Provider: providerID, ID: command.Model.ID, FinishReason: turn.FinishReason, DurationMS: turn.DurationMS, FirstTokenMS: turn.FirstTokenMS, RequestedProcessingTier: command.Model.ProcessingTier, ActualProcessingTier: turn.ActualProcessingTier, ReasoningEffort: provider.ModelReasoningEffort(command.Model)}
			if turn.Usage != nil {
				result.Usage = &workerproto.ModelUsage{InputTokens: turn.Usage.InputTokens, OutputTokens: turn.Usage.OutputTokens, CacheReadTokens: turn.Usage.CacheReadTokens, CacheReadKnown: turn.Usage.CacheReadKnown, CacheWriteTokens: turn.Usage.CacheWriteTokens, ReasoningTokens: turn.Usage.ReasoningTokens}
			}
			if err := emit(workerproto.Result{RunID: command.RunID, Kind: "model_result", Turn: turnID, Depth: depth, ModelResult: result}); err != nil {
				return "", err
			}
		}
		for _, source := range turn.Sources {
			if err := emit(workerproto.Result{RunID: command.RunID, Kind: "source", Turn: turnID, Depth: depth, Content: source}); err != nil {
				return "", err
			}
		}
		for _, call := range turn.HostedCalls {
			status := "succeeded"
			if call.Failure {
				status = "failed"
			}
			hostedEmit := func(result workerproto.Result) error {
				if result.TaskID == "" {
					result.Turn = turnID
				}
				return emit(result)
			}
			bounded, err := boundToolOutput(ctx, command.RunID, call.ID, call.Name, call.Result, nil, hostedEmit)
			if err != nil {
				return "", err
			}
			if err := emit(workerproto.Result{RunID: command.RunID, Kind: "tool", Turn: turnID, Depth: depth, Status: status, Content: bounded.event, Tool: &workerproto.ToolProgress{CallID: call.ID, Name: call.Name, Summary: "Executed by Provider", ProviderExecuted: true, OutputRef: bounded.reference, Truncated: bounded.truncated}}); err != nil {
				return "", err
			}
		}
		if len(turn.Calls) == 0 {
			scope.delegations.declineUnanswered(command.TaskID, prepared.reviews)
		}
		finishChecklist := false
		if len(turn.Calls) > 0 {
			finishCall := ""
			callErrors := make([]error, len(turn.Calls))
			checklistUpdates := 0
			for _, call := range turn.Calls {
				if call.Function.Name == "update_checklist" {
					checklistUpdates++
				}
			}
			for index, call := range turn.Calls {
				if call.Function.Name == "update_checklist" && checklistUpdates > 1 {
					callErrors[index] = errors.New("request only one checklist replacement per turn")
				}
				if call.Function.Name == "update_checklist" {
					var input checklistUpdate
					if decodeArguments(call.Function.Arguments, &input) == nil && input.Finish {
						if len(turn.Calls) != 1 || strings.TrimSpace(turn.Text) == "" {
							callErrors[index] = errors.New("finish=true requires a complete final answer as normal response text and no other tool calls")
						} else {
							finishCall = call.ID
						}
					}
				}
				if call.Function.Name != "question" {
					continue
				}
				if depth != 0 || command.SessionID == "" || len(turn.Calls) != 1 {
					callErrors[index] = errors.New("only the main Agent may ask a question, without other tool calls")
					continue
				}
				pending, err := questionRequest(call)
				if err != nil {
					callErrors[index] = err
					continue
				}
				questionMessage := turn.AssistantMessage(turn.Text)
				if err := retainModelMessage(ctx, command, turnID, "question", 0, questionMessage, depth, emit); err != nil {
					return "", err
				}
				messages = append(messages, questionMessage)
				if count, err := consumeInputs(nil); err != nil {
					return "", err
				} else if count > 0 {
					messages = completeInterruptedToolHistory(messages, "")
					continue turnLoop
				}
				if strings.TrimSpace(turn.Text) != "" {
					// Context and the pending questionnaire have independent result frames.
					reply := &workerproto.CompletedReply{Turn: turnID, FullBytes: len(turn.Text), Content: answerPreview(turn.Text, command.RunID, turnID)}
					if err := emit(workerproto.Result{RunID: command.RunID, Kind: "reply_checkpoint", Reply: reply}); err != nil {
						return "", err
					}
				}
				if err := emit(workerproto.Result{RunID: command.RunID, Kind: "question", Pending: &pending}); err != nil {
					return "", err
				}
				return "", nil
			}
			assistantText := turn.Text
			if finishCall == "" && exceedsToolBudget(assistantText) {
				assistantText = modelToolPreview(assistantText, &workerproto.OutputRef{RunID: command.RunID, Turn: turnID, Bytes: int64(len(turn.Text))})
			}
			assistantMessage := turn.AssistantMessage(assistantText)
			if err := retainModelMessage(ctx, command, turnID, "assistant", 0, assistantMessage, depth, emit); err != nil {
				return "", err
			}
			messages = append(messages, assistantMessage)
			checkpointed := false
			checkpointContinuation := func() error {
				if checkpointed || depth != 0 || command.Action != "resume" || strings.TrimSpace(turn.Text) == "" {
					return nil
				}
				reply := &workerproto.CompletedReply{Turn: turnID, FullBytes: len(turn.Text), Content: answerPreview(turn.Text, command.RunID, turnID)}
				if err := emit(workerproto.Result{RunID: command.RunID, Kind: "reply_checkpoint", Reply: reply}); err != nil {
					return err
				}
				checkpointed = true
				return nil
			}
			// Continuations have no user row to anchor tool-turn text. Preserve
			// it before tools can fail or be canceled. A potential final checklist
			// waits for its result so a successful finish has only one formal reply.
			if finishCall == "" {
				if err := checkpointContinuation(); err != nil {
					return "", err
				}
			}
			if err := emitContextUsage(ctx, command, messages, offeredTools, depth, emit); err != nil {
				return "", errors.Join(err, checkpointContinuation())
			}
			toolMessages, err := executeToolBatch(toolCtx, command, turnID, turn.Calls, callErrors, finishCall != "", &prepared, mcp, scope, depth, jobs, runChild, &toolWork, emit)
			if err != nil {
				return "", errors.Join(err, checkpointContinuation())
			}
			scope.delegations.declineUnanswered(command.TaskID, prepared.reviews)
			messages = append(messages, toolMessages...)
			if finishCall != "" && len(toolMessages) == 1 && toolMessages[0].ToolCallID == finishCall {
				var result checklistUpdate
				// A running, failed or truncated result cannot authorize completion.
				finishChecklist = json.Unmarshal([]byte(toolMessages[0].Content), &result) == nil && result.Finish && result.Items != nil
			}
			if !finishChecklist {
				if err := checkpointContinuation(); err != nil {
					return "", err
				}
				read := readRunningJob(turn.Calls, toolMessages)
				if read.id != "" && read == lastJobRead {
					if _, err := waitForResults(nil, func() (bool, bool) {
						pending := scope.events.jobRequired(command.RunID, command.TaskID, read.id)
						tools, _ := scope.events.pendingKinds(command.RunID, command.TaskID)
						return pending, pending && !tools && !scope.delegations.hasUncollectedRequired(command.TaskID)
					}); err != nil {
						return "", err
					}
					read = runningJobRead{}
				}
				lastJobRead = read
				continue
			}
		}
		if len(turn.Calls) == 0 || finishChecklist {
			lastJobRead = runningJobRead{}
			hasText := strings.TrimSpace(turn.Text) != ""
			if !hasText {
				if continuation, ok := turn.HostedContinuation(); ok {
					if err := retainModelMessage(ctx, command, turnID, "assistant", 0, continuation, depth, emit); err != nil {
						return "", err
					}
					messages = append(messages, continuation)
					continue
				}
				if !turn.StoppedNormally() {
					return "", errors.New("model returned an empty answer without a normal stop")
				}
			}
			preview := ""
			var reply *workerproto.CompletedReply
			// Empty final replies are lifecycle state, not replayable assistant messages.
			if hasText {
				preview = answerPreview(turn.Text, command.RunID, turnID)
				reply = &workerproto.CompletedReply{Turn: turnID, FullBytes: len(turn.Text), Content: preview}
				if !finishChecklist {
					message := provider.ChatMessage{Role: "assistant", Content: preview}
					if len(turn.Text) <= 8<<10 {
						message = turn.AssistantMessage(preview)
					}
					retained := message
					retained.Content = turn.Text // The next run also retains long formal answers in full.
					if err := retainModelMessage(ctx, command, turnID, "assistant", 0, retained, depth, emit); err != nil {
						return "", err
					}
					messages = append(messages, retained)
				}
			}
			if woke, err := waitForResults(reply, func() (bool, bool) {
				tools, jobs := scope.events.pendingKinds(command.RunID, command.TaskID)
				children := scope.delegations.hasUncollectedRequired(command.TaskID)
				return tools || jobs || children, jobs && !tools && !children
			}); err != nil {
				return "", err
			} else if woke {
				continue turnLoop
			}
			if err := ctx.Err(); err != nil {
				return "", err
			}
			if depth == 0 {
				notice, err := completion.check()
				if err != nil {
					return "", err
				}
				if notice.Content != "" {
					if err := retainModelMessage(ctx, command, turnID, "join", 0, notice, depth, emit); err != nil {
						return "", err
					}
					messages = append(messages, notice)
					continue turnLoop
				}
				completed := workerproto.Result{RunID: command.RunID, Kind: "model_complete"}
				if hasText {
					completed.Turn, completed.FullBytes = turnID, len(turn.Text)
				}
				if err := emit(completed); err != nil {
					return "", err
				}
			}
			if hasText {
				report = &workerproto.OutputRef{RunID: command.RunID, Turn: turnID, Bytes: int64(len(turn.Text))}
				if depth > 0 {
					return turn.Text, nil
				}
			}
			return preview, nil
		}
	}
}

const maxAnswerPreviewJSONBytes = 24 << 10

func answerPreview(full, runID string, turn int32) string {
	if len(full) <= 8<<10 {
		encoded, _ := json.Marshal(full)
		if len(encoded) <= maxAnswerPreviewJSONBytes {
			return full
		}
	}
	notice := fmt.Sprintf("\n\n[Full answer: %d bytes in model output for run %s, turn %d. Read it by page in the Session.]", len(full), runID, turn)
	low, high := 0, min(len(full), 7<<10)
	best := 0
	for low <= high {
		probe := low + (high-low)/2
		end := probe
		for end > 0 && !utf8.ValidString(full[:end]) {
			end--
		}
		encoded, _ := json.Marshal(full[:end] + notice)
		if len(encoded) <= maxAnswerPreviewJSONBytes {
			best = end
			low = probe + 1
		} else {
			high = probe - 1
		}
	}
	return full[:best] + notice
}
