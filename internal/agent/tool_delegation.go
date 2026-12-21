package agent

import (
	"context"
	"errors"
	"fmt"

	"vista/internal/appdirs"
	"vista/internal/debugconfig"
	"vista/internal/provider"
	"vista/internal/toolinput"
	"vista/internal/workerproto"
)

var delegateSchema = map[string]any{"type": "function", "function": map[string]any{
	"name": "delegate", "description": "Start bounded independent work. Returns a taskId immediately; reports arrive automatically. Inherits model, MCP servers and applicable tools. required (default) waits for the report before parent finalization. best_effort stops with the parent. detached survives parent completion/cancellation until explicit cancellation, Session close or its own completion/failure.",
	"parameters": map[string]any{"type": "object", "properties": map[string]any{
		"task":            map[string]any{"type": "string", "description": fmt.Sprintf("Nonempty task instructions, at most %d UTF-8 bytes. Include the goal, scope and acceptance criteria; put longer supporting material in a file and ask the child to read it.", workerproto.MaxPromptBytes)},
		"join":            map[string]any{"type": "string", "enum": []string{"required", "best_effort", "detached"}},
		"allowDelegation": map[string]any{"type": "boolean", "description": "Grant only this child the ability to split independent work it will verify or integrate. Omit normally: required children can ask you once if warranted. Set false to forbid even requests."},
	}, "required": []string{"task"}},
}}

func (r *toolRuntime) delegate(ctx context.Context, call provider.ToolCall) (string, error) {
	if r.scope.access(r.parent.TaskID, r.depth) != delegationAllowed {
		return "", errors.New("delegation is not allowed for this task; complete it directly")
	}
	if r.scope.delegations == nil {
		return "", errors.New("delegated tasks are unavailable")
	}
	var input struct {
		Task            string `json:"task"`
		Join            string `json:"join"`
		AllowDelegation *bool  `json:"allowDelegation"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if err := toolinput.CheckText("task", input.Task, workerproto.MaxPromptBytes, "Keep the goal, scope and acceptance criteria here; put longer supporting material in a file and ask the child to read it."); err != nil {
		return "", err
	}
	if input.Join == "" {
		input.Join = "required"
	}
	child := r.parent
	// A continuation resumes only its own saved context. Every delegated task
	// starts with its explicit task prompt, even when its parent was resumed.
	child.Action = ""
	child.Prompt = input.Task
	child.History = nil
	child.Images = nil // Session originals remain available through resource tools.
	if r.instructions != nil {
		child.ProjectRules = r.instructions.inherited()
	}
	child.Join = input.Join
	child.Debug = delegatedDebugMode(ctx, r.parent.Debug)
	// Persist registration before returning the task ID. The parent may finish
	// immediately after delegate, before the child's goroutine gets scheduled.
	prepare := func(taskID string) error {
		task := workerproto.AgentTask{ID: taskID, ParentID: r.parent.TaskID, Join: input.Join, Title: input.Task, Status: "started"}
		event := workerproto.Result{RunID: child.RunID, Kind: "agent_task", TaskID: taskID, ParentTaskID: r.parent.TaskID, Depth: r.depth + 1, Task: &task}
		if err := r.emit(event); err != nil {
			task.Status = "canceled"
			_ = r.emit(event)
			return err
		}
		return nil
	}
	plan := planDelegation(input.Task, input.Join, input.AllowDelegation, r.depth+1)
	result, err := r.scope.delegations.startPrepared(ctx, r.parent.TaskID, call.ID, input.Join, plan, prepare, func(childCtx context.Context, taskID string) (string, *workerproto.OutputRef, error) {
		child.ParentTaskID, child.TaskID = r.parent.TaskID, taskID
		var childReport *workerproto.OutputRef
		childEmit := func(result workerproto.Result) error {
			if result.Kind == "agent_task" && result.Task != nil && result.Task.ID == child.TaskID && result.Task.Status == "succeeded" {
				childReport = result.Task.Report
			}
			return r.emit(result)
		}
		answer, err := r.runChild(childCtx, child, childEmit)
		status := "succeeded"
		content := jsonTextPreview(textPrefix(answer, maxRuntimeReportBytes), 24<<10)
		if err != nil {
			status = "failed"
			content = workerproto.TextPreview(err.Error(), workerproto.MaxErrorBytes)
			if childCtx.Err() != nil {
				status = "canceled"
			}
		}
		event := workerproto.RuntimeEvent{ID: child.RunID + ":agent:" + taskID, RunID: child.RunID, Recipient: child.ParentTaskID, Kind: "agent", SourceID: taskID, Status: status, Content: content, Output: childReport}
		if eventErr := r.emit(workerproto.Result{RunID: child.RunID, Kind: "runtime_event", TaskID: taskID, ParentTaskID: child.ParentTaskID, Depth: r.depth + 1, RuntimeEvent: &event}); eventErr != nil {
			r.scope.events.fail(child.RunID, eventErr)
		} else {
			r.scope.events.publish(childCtx, event)
		}
		return answer, childReport, err
	})
	if err != nil {
		return "", err
	}
	return marshalResult(result)
}

// Sample the workspace's persisted debug setting when dispatching a new child
// task rather than inheriting a stale parent snapshot. Active calls keep their
// original setting; unreadable configuration falls back to the parent's flag.
func delegatedDebugMode(ctx context.Context, fallback bool) bool {
	configDir, err := appdirs.ConfigFor(ctx)
	if err != nil {
		return fallback
	}
	cfg, err := debugconfig.Read(configDir)
	if err != nil {
		return fallback
	}
	return cfg.Enabled
}

var cancelAgentSchema = map[string]any{"type": "function", "function": map[string]any{"name": "cancel_agent", "description": "Cancel one of your delegated tasks and its descendants when no longer needed. Waits for it to stop and returns its final status, or its report if it already finished.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"taskId": map[string]any{"type": "string"}}, "required": []string{"taskId"}}}}

func (r *toolRuntime) cancelAgent(ctx context.Context, call provider.ToolCall) (string, error) {
	if r.scope.access(r.parent.TaskID, r.depth) != delegationAllowed || r.scope.delegations == nil {
		return "", errors.New("delegated tasks are unavailable")
	}
	var input struct {
		TaskID string `json:"taskId"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	result, err := r.scope.delegations.cancel(ctx, r.parent.TaskID, input.TaskID)
	if err != nil {
		return "", err
	}
	result.ReadRef = reportReadRef(r.parent.SessionID, result.Report)
	return marshalResult(result)
}
