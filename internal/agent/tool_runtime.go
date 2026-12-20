package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"runtime"
	"slices"
	"strings"

	"vista/internal/provider"
	"vista/internal/resources"
	"vista/internal/toolinput"
	"vista/internal/tools"
	"vista/internal/workerproto"
)

// toolRuntime receives the current command and per-call event sink. A model
// switch or interjection is therefore visible to every subsequent tool call.
// Delegation invokes a runner supplied by the orchestration layer.
type toolRuntime struct {
	generated     *resources.Ref
	mediaStopped  string
	resourceInput *provider.Image
	definitions   toolSet
	mcp           *mcpManager
	scope         *runScope
	reviews       delegationReviews
	depth         int
	parent        workerproto.Command
	emit          func(workerproto.Result) error
	jobs          *tools.BackgroundManager
	runChild      func(context.Context, workerproto.Command, func(workerproto.Result) error) (string, error)
	instructions  *projectInstructionState
}

type toolGroup uint8

const (
	toolAlways toolGroup = iota
	toolMain
	toolMCP
	toolDelegation
	toolDelegationRequest
	toolDelegationDecision
	toolProcess
)

type toolDefinition struct {
	schema  map[string]any
	execute func(*toolRuntime, context.Context, provider.ToolCall) (string, error)
	group   toolGroup
}
type toolSet []toolDefinition

// Declarations and handlers share one ordered list, used both to advertise and
// dispatch tools. question is a control-flow operation handled by the run loop.
func builtinTools() toolSet {
	set := toolSet{
		{readFileSchema, (*toolRuntime).readFile, toolAlways},
		{readToolOutputSchema, (*toolRuntime).readToolOutput, toolAlways},
		{searchSchema, (*toolRuntime).search, toolAlways},
		{findFilesSchema, (*toolRuntime).findFiles, toolAlways},
		{webfetchSchema, (*toolRuntime).webfetch, toolAlways},
		{websearchSchema, (*toolRuntime).websearch, toolAlways},
		{writeFileSchema, (*toolRuntime).writeFile, toolAlways},
		{applyPatchSchema, (*toolRuntime).applyPatch, toolAlways},
		{shellSchema, (*toolRuntime).shell, toolProcess},
		{startBackgroundSchema, (*toolRuntime).startBackground, toolProcess},
		{stopBackgroundSchema, (*toolRuntime).stopBackground, toolProcess},
		{updateBackgroundTimeoutSchema, (*toolRuntime).updateBackgroundTimeout, toolProcess},
		{listSkillsSchema, (*toolRuntime).listSkills, toolAlways},
		{readSkillSchema, (*toolRuntime).readSkill, toolAlways},
		{projectInstructionsSchema, (*toolRuntime).projectInstructions, toolAlways},
		{readProjectInstructionSchema, (*toolRuntime).readProjectInstruction, toolAlways},
		{listSessionsSchema, (*toolRuntime).listSessions, toolAlways},
		{readSessionSchema, (*toolRuntime).readSession, toolAlways},
		{searchMessagesSchema, (*toolRuntime).searchMessages, toolAlways},
		{listResourcesSchema, (*toolRuntime).listResources, toolAlways},
		{readResourceSchema, (*toolRuntime).readResource, toolAlways},
		{publishResourceSchema, (*toolRuntime).publishResource, toolAlways},
		{stageResourceSchema, (*toolRuntime).stageResource, toolAlways},
		{closeSessionsSchema, (*toolRuntime).requestSessionAction, toolMain},
		{deleteSessionsSchema, (*toolRuntime).requestSessionAction, toolMain},
		{updateChecklistSchema, (*toolRuntime).updateChecklist, toolMain},
		{editInstructionsSchema, (*toolRuntime).editInstructions, toolMain},
		{questionSchema, nil, toolMain},
		{mcpListToolsSchema, (*toolRuntime).mcpListTools, toolMCP},
		{mcpCallToolSchema, (*toolRuntime).mcpCallTool, toolMCP},
		{delegateSchema, (*toolRuntime).delegate, toolDelegation},
		{cancelAgentSchema, (*toolRuntime).cancelAgent, toolDelegation},
		{requestDelegationSchema, (*toolRuntime).requestDelegation, toolDelegationRequest},
		{resolveDelegationSchema, (*toolRuntime).resolveDelegation, toolDelegationDecision},
	}
	if runtime.GOOS == "ios" {
		set = slices.DeleteFunc(set, func(tool toolDefinition) bool { return tool.group == toolProcess || tool.group == toolMCP })
	}
	return set
}

func (set toolSet) schemas(depth int, access delegationAccess, hasMCP bool) []map[string]any {
	schemas := make([]map[string]any, 0, len(set))
	for _, tool := range set {
		if tool.group == toolMain && depth != 0 || tool.group == toolMCP && !hasMCP ||
			tool.group == toolDelegation && access != delegationAllowed ||
			tool.group == toolDelegationRequest && access != delegationByRequest ||
			tool.group == toolDelegationDecision {
			continue
		}
		schemas = append(schemas, tool.schema)
	}
	return schemas
}

func (r *toolRuntime) execute(ctx context.Context, call provider.ToolCall) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	definitions := r.definitions
	if definitions == nil {
		definitions = append(builtinTools(), generationTools(r.parent, r.depth)...)
	}
	for _, tool := range definitions {
		if tool.schema["function"].(map[string]any)["name"] == call.Function.Name && tool.execute != nil {
			if r.instructions == nil {
				r.instructions = &projectInstructionState{}
			}
			if notice, err := r.instructions.prepare(ctx, call); notice != "" || err != nil {
				return notice, err
			}
			return tool.execute(r, ctx, call)
		}
	}
	return "", fmt.Errorf("unsupported tool %q", call.Function.Name)
}

func decodeArguments(raw string, dst any) error {
	if len(raw) > toolinput.MaxArgumentsBytes {
		return &toolinput.Error{Field: "arguments", ActualBytes: len(raw), MaxBytes: toolinput.MaxArgumentsBytes, Hint: "Reduce the JSON arguments; put lengthy supporting material in a file and reference its path."}
	}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return errors.New("tool arguments contain extra data")
	}
	return nil
}

func marshalResult(value any) (string, error) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}
